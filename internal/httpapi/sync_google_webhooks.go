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
		ip := ClientInfoFromContext(r.Context()).IP
		if ok, retry := limiter.Check(ip); !ok {
			w.Header().Set("Retry-After", strconv.Itoa(int(retry/time.Second)))
			w.WriteHeader(http.StatusTooManyRequests)
			return
		}
		if deps.Store == nil || deps.Store() == nil || deps.Jobs == nil || deps.Jobs() == nil {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		err := acceptGoogleNotification(r.Context(), deps, r.Header)
		switch {
		case errors.Is(err, errUnknownGoogleChannel):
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
	now := davNow(deps)
	verify := func(ctx context.Context, q *sqlcgen.Queries) (sqlcgen.GoogleCalendarChannel, error) {
		channel, err := q.GetGoogleChannel(ctx, channelID)
		if errors.Is(err, sql.ErrNoRows) {
			return channel, errUnknownGoogleChannel
		}
		if err != nil {
			return channel, err
		}
		tokenOK := subtle.ConstantTimeCompare([]byte(googleTokenHash(token)), []byte(channel.TokenHash)) == 1
		resourceOK := subtle.ConstantTimeCompare([]byte(resourceID), []byte(channel.ResourceID)) == 1
		if channel.State != "active" || !tokenOK || !resourceOK || channel.ExpiresAt <= now {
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
		if row.Kind != googleKind || row.UserStatus != "active" || row.CredentialCipher == "" || row.State == stateReauthorize {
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
		_, err = enqueueDAV(ctx, q, deps.Jobs(), channel.WorkspaceID, channel.ConnectionID)
		return err
	})
}

// googleChannelPlan is the change to an account's stored channels after the
// network calls a sync made.
type googleChannelPlan struct {
	add    []sqlcgen.InsertGoogleChannelParams
	remove []string
}

// planGoogleChannels opens, renews and closes the account's notification
// channels so each followed Calendar has one exactly while webhooks are on.
// fetched lists the Calendars the sync just read. Every failure is recorded
// and left to polling: nothing here fails the sync.
func planGoogleChannels(ctx context.Context, deps Dependencies, client *providersync.GoogleClient,
	settings sqlcgen.SyncProviderSetting, row sqlcgen.GetDAVConnectionRow, fetched davFetch) googleChannelPlan {
	var plan googleChannelPlan
	existing, err := deps.Store().Queries().ListGoogleChannels(ctx, sqlcgen.ListGoogleChannelsParams{
		WorkspaceID: row.WorkspaceID, ConnectionID: row.ID,
	})
	if err != nil {
		return plan
	}
	address, on := googleWebhooksOn(deps, settings)
	wanted := make(map[string]bool)
	if on {
		for _, item := range fetched.collections {
			wanted[item.collection.Href] = true
		}
	}
	now := deps.Clock.Now().UTC()
	stamp := func(t time.Time) string { return t.UTC().Format(db.TimestampFormat) }
	drop := func(channel sqlcgen.GoogleCalendarChannel) {
		if channel.State == "active" && channel.ExpiresAt > stamp(now) {
			_ = client.Stop(ctx, channel.ID, channel.ResourceID) // Best effort: an unknown channel expires on its own.
		}
		plan.remove = append(plan.remove, channel.ID)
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
	for _, item := range fetched.collections {
		href := item.collection.Href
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
			opened := openGoogleChannel(ctx, client, row, href, address, now)
			plan.add = append(plan.add, opened)
			keep = func(channel sqlcgen.GoogleCalendarChannel) bool {
				return opened.State != "active" && stillOpen(channel)
			}
		}
		for _, channel := range byHref[href] {
			if !keep(channel) {
				drop(channel)
			}
		}
	}
	return plan
}

// openGoogleChannel asks Google for a channel and returns the row to store,
// which records the refusal when Google says no.
func openGoogleChannel(ctx context.Context, client *providersync.GoogleClient, row sqlcgen.GetDAVConnectionRow,
	href, address string, now time.Time) sqlcgen.InsertGoogleChannelParams {
	stamp := func(t time.Time) string { return t.UTC().Format(db.TimestampFormat) }
	out := sqlcgen.InsertGoogleChannelParams{
		WorkspaceID: row.WorkspaceID, ConnectionID: row.ID, CalendarHref: href, Address: address,
		State: "failed", RetryAt: stamp(now.Add(googleChannelRetry)),
	}
	channelID, err := randomGoogleValue()
	if err != nil {
		out.ID, out.Detail = strconv.FormatInt(now.UnixNano(), 36), "Could not create a webhook channel."
		return out
	}
	out.ID = channelID
	token, err := randomGoogleValue()
	if err == nil {
		var channel providersync.GoogleChannel
		channel, err = client.Watch(ctx, href, providersync.GoogleWatchRequest{ID: channelID, Address: address, Token: token, TTL: googleChannelTTL})
		if err == nil {
			expires := channel.Expires
			if expires.IsZero() || expires.After(now.Add(googleChannelTTL)) {
				expires = now.Add(googleChannelTTL)
			}
			out.State, out.RetryAt = "active", ""
			out.TokenHash, out.ResourceID, out.ExpiresAt = googleTokenHash(token), channel.ResourceID, stamp(expires)
			return out
		}
	}
	out.Detail = err.Error()
	return out
}

// applyGoogleChannelPlan stores the channels a sync opened and forgets those
// it closed. The caller has checked that the sync still owns the account.
func applyGoogleChannelPlan(ctx context.Context, q *sqlcgen.Queries, connectionID string, plan googleChannelPlan) error {
	for _, channelID := range plan.remove {
		if err := q.DeleteGoogleChannel(ctx, sqlcgen.DeleteGoogleChannelParams{ConnectionID: connectionID, ID: channelID}); err != nil {
			return err
		}
	}
	for _, channel := range plan.add {
		if err := q.InsertGoogleChannel(ctx, channel); err != nil {
			return err
		}
	}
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
