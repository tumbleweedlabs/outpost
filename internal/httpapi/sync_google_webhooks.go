package httpapi

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"net/http"
	"net/netip"
	"strconv"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/providersync"
	"github.com/tumbleweedlabs/outpost/internal/syncconn"
)

// googleWebhookPath receives Google Calendar change notifications. It is not
// part of the public API: only Google calls it, with a channel Outpost opened.
const googleWebhookPath = "/api/v1/sync/google/notifications"

const (
	// googleChannelTTL is how long Outpost asks Google to keep a channel open.
	googleChannelTTL = 7 * 24 * time.Hour
	// googleChannelRenewal opens a replacement channel this long before the
	// current one expires. Accounts sync at least every idle polling interval
	// (at most four hours), so a channel is renewed well before it lapses.
	googleChannelRenewal = 24 * time.Hour
	// googleChannelRetry waits this long before asking Google again after it
	// refused a channel. Polling keeps the Calendar current meanwhile.
	googleChannelRetry = time.Hour
	// googleWebhookSpacing is the shortest gap between two syncs a burst of
	// notifications can cause. Later notifications in the gap leave the
	// account due, and the poller runs it once the gap has passed.
	googleWebhookSpacing = 30 * time.Second
	// Senders of this many requests that match no open channel within the
	// window are refused until the window passes.
	googleWebhookFailures = 30
	googleWebhookWindow   = 10 * time.Minute
)

// googleWebhookAddress returns where Google should send notifications, or
// why it cannot: Google only calls a public HTTPS address with a certificate
// from a public certificate authority.
func googleWebhookAddress(cfg *config.Config) (string, string) {
	if cfg == nil || cfg.ParsedPublicURL() == nil {
		return "", "Outpost has no public URL. Set OUTPOST_PUBLIC_URL to the HTTPS address Google can reach."
	}
	u := cfg.ParsedPublicURL()
	if !strings.EqualFold(u.Scheme, "https") {
		return "", "OUTPOST_PUBLIC_URL must use HTTPS. Google only sends notifications to an HTTPS address with a certificate from a public certificate authority."
	}
	if !publicWebhookHost(u.Hostname()) {
		return "", "OUTPOST_PUBLIC_URL must be a public internet name Google can reach, not " + u.Hostname() + "."
	}
	return strings.TrimSuffix(cfg.PublicURL, "/") + googleWebhookPath, ""
}

// publicWebhookHost reports whether host could be reached from the internet
// with a publicly trusted certificate: a dotted DNS name outside the names
// reserved for local networks, or a public IP address.
func publicWebhookHost(host string) bool {
	host = strings.TrimSuffix(strings.ToLower(host), ".")
	if addr, err := netip.ParseAddr(host); err == nil {
		addr = addr.Unmap()
		return addr.IsGlobalUnicast() && !addr.IsPrivate() && !addr.IsLoopback() && !addr.IsLinkLocalUnicast()
	}
	if !strings.Contains(host, ".") {
		return false
	}
	for _, suffix := range []string{".localhost", ".local", ".internal", ".lan", ".home", ".home.arpa", ".corp", ".test", ".example", ".invalid", ".onion"} {
		if strings.HasSuffix(host, suffix) {
			return false
		}
	}
	return true
}

// googleWebhooksOn reports whether Outpost opens Google channels now.
func googleWebhooksOn(deps Dependencies, settings sqlcgen.SyncProviderSetting) (string, bool) {
	if !settings.GoogleWebhooks || deps.Config == nil {
		return "", false
	}
	address, _ := googleWebhookAddress(deps.Config())
	return address, address != ""
}

func googleTokenHash(token string) string {
	sum := sha256.Sum256([]byte(token))
	return hex.EncodeToString(sum[:])
}

func randomGoogleValue() (string, error) {
	raw := make([]byte, 32)
	if _, err := rand.Read(raw); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(raw), nil
}

var errUnknownGoogleChannel = errors.New("unknown Google channel")

// registerGoogleWebhooks adds the notification endpoint. Notifications carry
// no content Outpost uses: the body is never read, and a verified
// notification only makes the account due for its normal incremental sync.
// The Workspace always comes from the stored channel, never the request.
func registerGoogleWebhooks(root chi.Router, deps Dependencies) {
	limiter := auth.NewLoginRateLimiter(deps.Clock, auth.RateLimitConfig{
		MaxUserAttempts: googleWebhookFailures, MaxIPAttempts: googleWebhookFailures, Window: googleWebhookWindow,
	})
	root.Post(googleWebhookPath, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		if deps.Store == nil || deps.Store() == nil || deps.SyncConn == nil || deps.SyncConn() == nil {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		err := acceptGoogleNotification(r.Context(), deps, r.Header)
		switch {
		case errors.Is(err, errUnknownGoogleChannel):
			// Only misses count, and only after the check: a sender that
			// also forwards many stale channels (Google itself, or every
			// request behind one proxy) still reaches its live ones.
			ip := ClientInfoFromContext(r.Context()).IP
			if ok, retry := limiter.Check(ip); !ok {
				w.Header().Set("Retry-After", strconv.Itoa(int(retry/time.Second)))
				w.WriteHeader(http.StatusTooManyRequests)
				return
			}
			limiter.RecordFailure(ip)
			w.WriteHeader(http.StatusNotFound)
		case err != nil:
			if deps.Logger != nil {
				deps.Logger.Error("google webhook notification failed", "error", err)
			}
			w.WriteHeader(http.StatusInternalServerError)
		default:
			w.WriteHeader(http.StatusOK)
		}
	})
}

// acceptGoogleNotification checks a notification against the channel it
// names and marks the account due. It returns errUnknownGoogleChannel for
// anything that is not a live channel Outpost opened.
func acceptGoogleNotification(ctx context.Context, deps Dependencies, header http.Header) error {
	channelID := header.Get("X-Goog-Channel-ID")
	token := header.Get("X-Goog-Channel-Token")
	resourceID := header.Get("X-Goog-Resource-ID")
	state := header.Get("X-Goog-Resource-State")
	if channelID == "" || len(channelID) > 64 || token == "" || len(token) > 256 || resourceID == "" || len(resourceID) > 256 {
		return errUnknownGoogleChannel
	}
	store := deps.Store()
	now := deps.Clock.Now().UTC().Format(db.TimestampFormat)
	verify := func(ctx context.Context, q *sqlcgen.Queries) (sqlcgen.GoogleCalendarChannel, error) {
		channel, err := q.GetGoogleChannel(ctx, channelID)
		if errors.Is(err, sql.ErrNoRows) {
			return channel, errUnknownGoogleChannel
		}
		if err != nil {
			return channel, err
		}
		tokenOK := subtle.ConstantTimeCompare([]byte(googleTokenHash(token)), []byte(channel.TokenHash)) == 1
		// An opening channel has no resource ID until Google's reply is
		// stored; its token, which only Google holds, still has to match.
		resourceOK := channel.State == "opening" || subtle.ConstantTimeCompare([]byte(resourceID), []byte(channel.ResourceID)) == 1
		live := channel.State == "active" || channel.State == "opening"
		if !live || channel.TokenHash == "" || !tokenOK || !resourceOK || channel.ExpiresAt <= now {
			return channel, errUnknownGoogleChannel
		}
		return channel, nil
	}
	// Check with a read first, so requests that match nothing never wait for
	// the write lock.
	if _, err := verify(ctx, store.Queries()); err != nil {
		return err
	}
	if state == "sync" {
		return nil // Google confirms a new channel; nothing changed.
	}
	return store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		channel, err := verify(ctx, q)
		if err != nil {
			return err
		}
		settings, err := q.GetSyncProviderSettings(ctx)
		if err != nil {
			return err
		}
		if _, on := googleWebhooksOn(deps, settings); !on {
			return nil // Webhooks were turned off; the next sync closes this channel.
		}
		row, err := q.GetDAVConnection(ctx, sqlcgen.GetDAVConnectionParams{WorkspaceID: channel.WorkspaceID, ID: channel.ConnectionID})
		if errors.Is(err, sql.ErrNoRows) {
			return errUnknownGoogleChannel
		}
		if err != nil {
			return err
		}
		if row.Kind != syncconn.KindGoogle || row.UserStatus != "active" || row.CredentialCipher == "" || row.State == syncconn.StateReauthorize {
			return nil
		}
		if err := q.BumpGoogleWebhook(ctx, sqlcgen.BumpGoogleWebhookParams{
			ConnectionID: channel.ConnectionID, WorkspaceID: channel.WorkspaceID,
		}); err != nil {
			return err
		}
		if row.LastAttemptAt > deps.Clock.Now().Add(-googleWebhookSpacing).UTC().Format(db.TimestampFormat) {
			return nil // Synced moments ago: the poller runs it once the gap passes.
		}
		_, err = deps.SyncConn().EnqueueSyncTx(ctx, q, channel.WorkspaceID, channel.ConnectionID)
		return err
	})
}

// syncGoogleChannels opens, renews and closes the account's notification
// channels so each followed Calendar has one exactly while webhooks are on.
// fetched lists the Calendars the sync just read. Each change is stored as
// soon as Google answers it, not with the rest of the sync: Google notifies a
// new channel before it replies, and a sync that fails later must not forget
// the channels it opened or stopped. Every failure is recorded and left to
// polling: nothing here fails the sync.
func syncGoogleChannels(ctx context.Context, deps Dependencies, client *providersync.GoogleClient,
	settings sqlcgen.SyncProviderSetting, row sqlcgen.GetDAVConnectionRow, fetched syncconn.FetchResult) {
	store := deps.Store()
	existing, err := store.Queries().ListGoogleChannels(ctx, sqlcgen.ListGoogleChannelsParams{
		WorkspaceID: row.WorkspaceID, ConnectionID: row.ID,
	})
	if err != nil {
		logGoogleChannelError(deps, row.ID, err)
		return
	}
	address, on := googleWebhooksOn(deps, settings)
	wanted := make(map[string]bool)
	if on {
		for _, item := range fetched.Collections {
			wanted[item.Collection.Href] = true
		}
	}
	now := deps.Clock.Now().UTC()
	stamp := func(t time.Time) string { return t.UTC().Format(db.TimestampFormat) }
	// drop stops a channel and forgets it. A channel left opening by an
	// earlier sync has no resource ID to stop it with; it expires on its own.
	drop := func(channel sqlcgen.GoogleCalendarChannel) {
		if channel.State == "active" && channel.ExpiresAt > stamp(now) {
			_ = client.Stop(ctx, channel.ID, channel.ResourceID) // Best effort: an unknown channel expires on its own.
		}
		err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			return q.DeleteGoogleChannel(ctx, sqlcgen.DeleteGoogleChannelParams{ConnectionID: row.ID, ID: channel.ID})
		})
		logGoogleChannelError(deps, row.ID, err)
	}
	// stillOpen channels keep notifying until a replacement exists.
	stillOpen := func(channel sqlcgen.GoogleCalendarChannel) bool {
		return channel.State == "active" && channel.Address == address && channel.ExpiresAt > stamp(now)
	}
	byHref := make(map[string][]sqlcgen.GoogleCalendarChannel)
	for _, channel := range existing {
		if !wanted[channel.CalendarHref] {
			drop(channel)
			continue
		}
		byHref[channel.CalendarHref] = append(byHref[channel.CalendarHref], channel)
	}
	for _, item := range fetched.Collections {
		href := item.Collection.Href
		if !wanted[href] {
			continue
		}
		wanted[href] = false // A Calendar listed twice is handled once.
		var current, waiting string
		var currentExpires string
		for _, channel := range byHref[href] {
			switch {
			case channel.Address != address:
			case channel.State == "active" && channel.ExpiresAt > stamp(now.Add(googleChannelRenewal)):
				if channel.ExpiresAt > currentExpires {
					current, currentExpires = channel.ID, channel.ExpiresAt
				}
			case channel.State == "failed" && channel.RetryAt > stamp(now):
				waiting = channel.ID
			}
		}
		var keep func(sqlcgen.GoogleCalendarChannel) bool
		switch {
		case current != "":
			keep = func(channel sqlcgen.GoogleCalendarChannel) bool { return channel.ID == current }
		case waiting != "":
			// Google refused recently: wait out the retry delay.
			keep = func(channel sqlcgen.GoogleCalendarChannel) bool { return channel.ID == waiting || stillOpen(channel) }
		default:
			// The replacement opens before the channel it replaces stops.
			opened, active := openGoogleChannel(ctx, deps, client, row, href, address, now)
			keep = func(channel sqlcgen.GoogleCalendarChannel) bool {
				return channel.ID == opened || (!active && stillOpen(channel))
			}
		}
		for _, channel := range byHref[href] {
			if !keep(channel) {
				drop(channel)
			}
		}
	}
}

// openGoogleChannel asks Google for a channel, storing it first as opening
// and then as active, or as failed with Google's reason. It returns the
// stored channel's ID and whether Google opened it.
func openGoogleChannel(ctx context.Context, deps Dependencies, client *providersync.GoogleClient, row sqlcgen.GetDAVConnectionRow,
	href, address string, now time.Time) (string, bool) {
	store := deps.Store()
	stamp := func(t time.Time) string { return t.UTC().Format(db.TimestampFormat) }
	insert := func(channel sqlcgen.InsertGoogleChannelParams) error {
		return store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error { return q.InsertGoogleChannel(ctx, channel) })
	}
	channel := sqlcgen.InsertGoogleChannelParams{
		WorkspaceID: row.WorkspaceID, ConnectionID: row.ID, CalendarHref: href, Address: address,
	}
	channelID, err := randomGoogleValue()
	var token string
	if err == nil {
		token, err = randomGoogleValue()
	}
	if err != nil {
		channel.ID = strconv.FormatInt(now.UnixNano(), 36)
		channel.State, channel.RetryAt, channel.Detail = "failed", stamp(now.Add(googleChannelRetry)), "Could not create a webhook channel."
		logGoogleChannelError(deps, row.ID, insert(channel))
		return channel.ID, false
	}
	channel.ID, channel.State, channel.TokenHash = channelID, "opening", googleTokenHash(token)
	channel.ExpiresAt = stamp(now.Add(googleChannelTTL))
	if err := insert(channel); err != nil {
		// The account is gone or the database is unavailable: ask nothing of Google.
		logGoogleChannelError(deps, row.ID, err)
		return "", false
	}
	result := sqlcgen.SetGoogleChannelResultParams{ConnectionID: row.ID, ID: channelID, State: "active"}
	opened, err := client.Watch(ctx, href, providersync.GoogleWatchRequest{ID: channelID, Address: address, Token: token, TTL: googleChannelTTL})
	if err == nil {
		expires := opened.Expires
		if expires.IsZero() || expires.After(now.Add(googleChannelTTL)) {
			expires = now.Add(googleChannelTTL)
		}
		result.ResourceID, result.ExpiresAt = opened.ResourceID, stamp(expires)
	} else {
		result.State, result.RetryAt, result.Detail = "failed", stamp(now.Add(googleChannelRetry)), err.Error()
	}
	logGoogleChannelError(deps, row.ID, store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		return q.SetGoogleChannelResult(ctx, result)
	}))
	return channelID, result.State == "active"
}

func logGoogleChannelError(deps Dependencies, connectionID string, err error) {
	if err != nil && deps.Logger != nil {
		deps.Logger.Warn("google webhook channel update failed", "connection_id", connectionID, "error", err)
	}
}

// stopGoogleChannelsOnDisconnect asks Google to stop the account's open
// channels once the disconnect that deletes them commits. It is best effort:
// Google ends a channel it is not told about when the channel expires, and
// until then its notifications match nothing.
func stopGoogleChannelsOnDisconnect(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, workspace, connectionID string) error {
	row, err := q.GetDAVConnection(ctx, sqlcgen.GetDAVConnectionParams{WorkspaceID: workspace, ID: connectionID})
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil || row.Kind != syncconn.KindGoogle {
		return err
	}
	channels, err := q.ListGoogleChannels(ctx, sqlcgen.ListGoogleChannelsParams{WorkspaceID: workspace, ConnectionID: connectionID})
	if err != nil {
		return err
	}
	now := deps.Clock.Now().UTC().Format(db.TimestampFormat)
	var open []sqlcgen.GoogleCalendarChannel
	for _, channel := range channels {
		if channel.State == "active" && channel.ResourceID != "" && channel.ExpiresAt > now {
			open = append(open, channel)
		}
	}
	if len(open) == 0 {
		return nil
	}
	settings, err := q.GetSyncProviderSettings(ctx)
	if err != nil {
		return err
	}
	svc := deps.SyncConn()
	db.AfterCommit(ctx, func() {
		if svc == nil {
			return
		}
		ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 15*time.Second)
		defer cancel()
		session, err := svc.OpenSession(ctx, settings, row)
		if err != nil {
			logGoogleChannelError(deps, connectionID, err)
			return
		}
		logGoogleChannelError(deps, connectionID, session.DoGoogle(ctx, func(client *providersync.GoogleClient) error {
			var first error
			for _, channel := range open {
				if err := client.Stop(ctx, channel.ID, channel.ResourceID); err != nil && first == nil {
					first = err
				}
			}
			return first
		}))
	})
	return nil
}

// googleWebhookState summarizes an account's channels for its Settings card:
// off, pending until the next sync opens them, active, or failed with
// Google's reason.
func googleWebhookState(ctx context.Context, q *sqlcgen.Queries, workspace, connectionID string, on bool,
	collections []sqlcgen.DavCollection, now string) (string, string, error) {
	if !on {
		return "off", "", nil
	}
	channels, err := q.ListGoogleChannels(ctx, sqlcgen.ListGoogleChannelsParams{WorkspaceID: workspace, ConnectionID: connectionID})
	if err != nil {
		return "", "", err
	}
	open := make(map[string]bool)
	failed := make(map[string]string)
	for _, channel := range channels {
		switch {
		case channel.State == "active" && channel.ExpiresAt > now:
			open[channel.CalendarHref] = true
		case channel.State == "failed":
			failed[channel.CalendarHref] = channel.Detail
		}
	}
	state := "active"
	for _, collection := range collections {
		if !collection.CalendarID.Valid || !collection.Available || collection.Pillar != string(providersync.PillarCalendar) {
			continue
		}
		if detail, ok := failed[collection.Href]; ok && !open[collection.Href] {
			return "failed", detail, nil
		}
		if !open[collection.Href] {
			state = "pending"
		}
	}
	return state, "", nil
}
