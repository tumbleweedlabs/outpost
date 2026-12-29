package httpapi

import (
	"context"
	"net/http"
	"net/url"
	"strconv"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/logging"
	"github.com/tumbleweedlabs/outpost/internal/version"
)

const (
	// HeaderMobileProtocolRevision carries the mobile app's integer protocol
	// revision on HTTP API and OAuth token requests (ADR-0037).
	HeaderMobileProtocolRevision = "X-Outpost-Mobile-Protocol"

	// ParamMobileProtocolRevision carries the mobile app's integer protocol
	// revision in query strings (GET /api/v1/oauth/authorize) or form/JSON
	// payloads.
	ParamMobileProtocolRevision = "mobile_protocol_revision"

	// HeaderDriveProtocolRevision carries Outpost Drive's integer protocol
	// revision on HTTP API and OAuth requests (ADR-0039).
	HeaderDriveProtocolRevision = "X-Outpost-Drive-Protocol"

	// ParamDriveProtocolRevision carries Outpost Drive's integer protocol
	// revision in query strings (GET /api/v1/oauth/authorize) or form payloads
	// (POST /api/v1/oauth/token).
	ParamDriveProtocolRevision = "drive_protocol_revision"

	// CodeAppTooOld is the stable machine-readable error code returned with
	// HTTP 426 Upgrade Required when a first-party client's protocol revision
	// is missing (where required) or below the Instance's minimum supported
	// revision.
	CodeAppTooOld = "app_too_old"
)

// clientProtocolStatus classifies the outcome of evaluating a client's protocol
// revision against the Instance's minimum supported revision.
type clientProtocolStatus int

const (
	clientProtocolOK clientProtocolStatus = iota
	clientProtocolTooOld
	clientProtocolInvalid
)

// clientProtocolResult captures the evaluated revision and any refusal detail
// so the gate can emit either OAuth errors or RFC 9457 Problem Details.
type clientProtocolResult struct {
	Profile      *clientProtocolProfile
	Status       clientProtocolStatus
	Revision     int
	MinRevision  int
	ErrorMessage string
}

// clientProtocolProfile declaratively defines a first-party native client's
// wire signals, policy callback, post-auth enforcement posture, and refusal
// phrasing.
type clientProtocolProfile struct {
	ClientID              string
	HeaderName            string
	ParamName             string
	MinRevisionField      string
	SetProblemMinRevision func(*Problem, int)
	ProtocolLabel         string
	UpdateTarget          string
	RequireHeaderPostAuth bool
	DefaultPolicy         version.ClientProtocolPolicy
	PolicyFn              func() version.ClientProtocolPolicy
}

func (p *clientProtocolProfile) policy() version.ClientProtocolPolicy {
	if p.PolicyFn != nil {
		return p.PolicyFn().Normalize(p.DefaultPolicy)
	}
	return p.DefaultPolicy.Normalize(p.DefaultPolicy)
}

func (p *clientProtocolProfile) hasHeader(r *http.Request) bool {
	return r != nil && p.HeaderName != "" && len(r.Header.Values(p.HeaderName)) > 0
}

func (p *clientProtocolProfile) paramValues(params url.Values) []string {
	if params == nil || p.ParamName == "" {
		return nil
	}
	return params[p.ParamName]
}

func (p *clientProtocolProfile) signalLabel(r *http.Request, params url.Values, extraClientID string) (string, bool) {
	hasHdr := p.hasHeader(r)
	hasParam := len(p.paramValues(params)) > 0 || (extraClientID != "" && p.ClientID == extraClientID)
	switch {
	case hasHdr && hasParam:
		if p.HeaderName != "" && p.ParamName != "" {
			return p.HeaderName + "/" + p.ParamName, true
		}
		if p.HeaderName != "" {
			return p.HeaderName, true
		}
		return p.ParamName, true
	case hasHdr:
		if p.HeaderName != "" {
			return p.HeaderName, true
		}
		return p.ClientID, true
	case hasParam:
		if p.ParamName != "" {
			return p.ParamName, true
		}
		return p.ClientID, true
	default:
		return "", false
	}
}

func (p *clientProtocolProfile) hasSignal(r *http.Request, params url.Values) bool {
	return p.hasHeader(r) || len(p.paramValues(params)) > 0
}

func (p *clientProtocolProfile) evaluate(r *http.Request, paramValues []string, required bool) clientProtocolResult {
	policy := p.policy()

	var headerVals []string
	if r != nil && p.HeaderName != "" {
		headerVals = r.Header.Values(p.HeaderName)
	}
	headerRev, hasHeader, errMsg := parseSingleProtocolValues(headerVals, p.HeaderName+" header")
	if errMsg != "" {
		return clientProtocolResult{
			Profile:      p,
			Status:       clientProtocolInvalid,
			MinRevision:  policy.Min,
			ErrorMessage: errMsg,
		}
	}

	paramRev, hasParam, errMsg := parseSingleProtocolValues(paramValues, p.ParamName+" parameter")
	if errMsg != "" {
		return clientProtocolResult{
			Profile:      p,
			Status:       clientProtocolInvalid,
			MinRevision:  policy.Min,
			ErrorMessage: errMsg,
		}
	}

	if hasHeader && hasParam && headerRev != paramRev {
		return clientProtocolResult{
			Profile:      p,
			Status:       clientProtocolInvalid,
			MinRevision:  policy.Min,
			ErrorMessage: "conflicting " + p.ProtocolLabel + " protocol revision values in header and parameter",
		}
	}

	if !hasHeader && !hasParam {
		if !required {
			return clientProtocolResult{
				Profile:     p,
				Status:      clientProtocolOK,
				MinRevision: policy.Min,
			}
		}
		return clientProtocolResult{
			Profile:      p,
			Status:       clientProtocolTooOld,
			Revision:     0,
			MinRevision:  policy.Min,
			ErrorMessage: p.ProtocolLabel + " protocol revision is required; please update " + p.UpdateTarget,
		}
	}

	rev := paramRev
	if hasHeader {
		rev = headerRev
	}
	if rev < policy.Min {
		return clientProtocolResult{
			Profile:      p,
			Status:       clientProtocolTooOld,
			Revision:     rev,
			MinRevision:  policy.Min,
			ErrorMessage: p.ProtocolLabel + " protocol revision is no longer supported; please update " + p.UpdateTarget,
		}
	}
	return clientProtocolResult{
		Profile:     p,
		Status:      clientProtocolOK,
		Revision:    rev,
		MinRevision: policy.Min,
	}
}

// clientProtocolGate owns an ordered slice of declarative first-party client
// protocol profiles and enforces consistent multi-client conflict rejection,
// pre-auth optional checks, post-auth required checks, OAuth authorize/token
// gating, and Mobile Pairing exchange checks.
type clientProtocolGate struct {
	profiles []clientProtocolProfile
}

func newClientProtocolGate(profiles ...clientProtocolProfile) *clientProtocolGate {
	cloned := make([]clientProtocolProfile, len(profiles))
	copy(cloned, profiles)
	return &clientProtocolGate{profiles: cloned}
}

func newDefaultClientProtocolGate(mobileFn, driveFn func() version.ClientProtocolPolicy) *clientProtocolGate {
	return newClientProtocolGate(
		clientProtocolProfile{
			ClientID:         auth.ClientIDMobile,
			HeaderName:       HeaderMobileProtocolRevision,
			ParamName:        ParamMobileProtocolRevision,
			MinRevisionField: "min_mobile_protocol_revision",
			SetProblemMinRevision: func(p *Problem, minRev int) {
				p.MinMobileProtocolRevision = minRev
			},
			ProtocolLabel:         "mobile app",
			UpdateTarget:          "the app",
			RequireHeaderPostAuth: false,
			DefaultPolicy:         version.DefaultMobileProtocolPolicy(),
			PolicyFn:              mobileFn,
		},
		clientProtocolProfile{
			ClientID:         auth.ClientIDDrive,
			HeaderName:       HeaderDriveProtocolRevision,
			ParamName:        ParamDriveProtocolRevision,
			MinRevisionField: "min_drive_protocol_revision",
			SetProblemMinRevision: func(p *Problem, minRev int) {
				p.MinDriveProtocolRevision = minRev
			},
			ProtocolLabel:         "Outpost Drive",
			UpdateTarget:          "Outpost Drive",
			RequireHeaderPostAuth: true,
			DefaultPolicy:         version.DefaultDriveProtocolPolicy(),
			PolicyFn:              driveFn,
		},
	)
}

type clientProtocolGateCtxKey struct{}

func clientProtocolGateContextMiddleware(gate *clientProtocolGate) func(http.Handler) http.Handler {
	if gate == nil {
		panic("httpapi: nil clientProtocolGate")
	}
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			ctx := context.WithValue(r.Context(), clientProtocolGateCtxKey{}, gate)
			next.ServeHTTP(w, r.WithContext(ctx))
		})
	}
}

func clientProtocolGateFromContext(ctx context.Context) *clientProtocolGate {
	if ctx != nil {
		if gate, ok := ctx.Value(clientProtocolGateCtxKey{}).(*clientProtocolGate); ok && gate != nil {
			return gate
		}
	}
	return newDefaultClientProtocolGate(nil, nil)
}

func (g *clientProtocolGate) profileByClientID(clientID string) *clientProtocolProfile {
	for i := range g.profiles {
		if g.profiles[i].ClientID == clientID {
			return &g.profiles[i]
		}
	}
	return nil
}

// policyForClient evaluates and normalizes the active policy callback for the
// given registered OAuth client ID.
func (g *clientProtocolGate) policyForClient(clientID string) (version.ClientProtocolPolicy, bool) {
	p := g.profileByClientID(clientID)
	if p == nil {
		return version.ClientProtocolPolicy{}, false
	}
	return p.policy(), true
}

func (g *clientProtocolGate) conflictingSignals(r *http.Request, params url.Values, extraClientID string) []string {
	var signals []string
	for i := range g.profiles {
		if label, ok := g.profiles[i].signalLabel(r, params, extraClientID); ok {
			signals = append(signals, label)
		}
	}
	if len(signals) < 2 {
		return nil
	}
	return signals
}

func formatProtocolConflictMessage(signals []string) string {
	if len(signals) == 2 {
		return "conflicting protocol headers: " + signals[0] + " and " + signals[1] + " cannot both be sent"
	}
	return "conflicting protocol headers: " + strings.Join(signals, ", ") + " cannot be combined"
}

func protocolConflictProblem(r *http.Request, msg string) *Problem {
	p := NewProblem(http.StatusBadRequest, "invalid_request", msg)
	if r != nil {
		p.RequestID = logging.RequestIDFromContext(r.Context())
	}
	return p.WithHeader("Cache-Control", "no-store")
}

// checkAPIRequestPreAuth rejects multi-client protocol header conflicts (400)
// and validates any explicitly supplied registered profile header (400/426)
// strictly before token or session authentication.
func (g *clientProtocolGate) checkAPIRequestPreAuth(r *http.Request) *Problem {
	if conflicts := g.conflictingSignals(r, nil, ""); len(conflicts) > 0 {
		return protocolConflictProblem(r, formatProtocolConflictMessage(conflicts))
	}
	for i := range g.profiles {
		p := &g.profiles[i]
		if !p.hasHeader(r) {
			continue
		}
		if res := p.evaluate(r, nil, false); res.Status != clientProtocolOK {
			return res.problem(r)
		}
	}
	return nil
}

// checkAPIRequestPostAuth enforces required protocol headers after bearer
// authentication for profiles configured with RequireHeaderPostAuth: true
// (such as outpost-drive), refusing with 426 app_too_old without revoking
// tokens.
func (g *clientProtocolGate) checkAPIRequestPostAuth(r *http.Request, principal *authctx.Principal) *Problem {
	if principal == nil || principal.AuthKind != authctx.AuthKindOAuthBearer {
		return nil
	}
	p := g.profileByClientID(principal.OAuthClientID)
	if p == nil || !p.RequireHeaderPostAuth {
		return nil
	}
	if res := p.evaluate(r, nil, true); res.Status != clientProtocolOK {
		return res.problem(r)
	}
	return nil
}

// enforceOAuthAuthorize runs deterministic symmetric protocol checks on
// GET /api/v1/oauth/authorize:
//  1. Multi-client signal conflict -> direct OAuth JSON 400 invalid_request.
//  2. Optional validation of any explicitly supplied non-matching profile
//     header/query signal -> direct OAuth JSON 400 / 426.
//  3. Required check for matching clientID -> 302 redirect ONLY when
//     verifyRedirect confirms redirectURI is registered for that client,
//     otherwise direct OAuth JSON 426 / 400.
//
// Returns true when the request may proceed, or false after writing the refusal.
func (g *clientProtocolGate) enforceOAuthAuthorize(
	w http.ResponseWriter,
	r *http.Request,
	query url.Values,
	clientID, redirectURI, issuer string,
	verifyRedirect func(context.Context, string, string) error,
) bool {
	if conflicts := g.conflictingSignals(r, query, ""); len(conflicts) > 0 {
		writeOAuthErrorDescription(w, http.StatusBadRequest, "invalid_request", formatProtocolConflictMessage(conflicts))
		return false
	}
	for i := range g.profiles {
		p := &g.profiles[i]
		if p.ClientID == clientID || !p.hasSignal(r, query) {
			continue
		}
		if res := p.evaluate(r, p.paramValues(query), false); res.Status != clientProtocolOK {
			res.writeOAuthError(w)
			return false
		}
	}
	if p := g.profileByClientID(clientID); p != nil {
		if res := p.evaluate(r, p.paramValues(query), true); res.Status != clientProtocolOK {
			if verifyRedirect != nil && verifyRedirect(r.Context(), p.ClientID, redirectURI) == nil {
				res.redirectOAuthError(w, r, issuer, redirectURI, query.Get("state"))
				return false
			}
			res.writeOAuthError(w)
			return false
		}
	}
	return true
}

// enforceOAuthTokenPreLookup runs pre-lookup protocol checks on
// POST /api/v1/oauth/token strictly before Authorization / client_secret /
// client lookup and without recording MCP auth failures:
//  1. Multi-client signal conflict -> direct OAuth JSON 400 invalid_request.
//  2. Optional validation of explicitly supplied headers/form params for every
//     registered profile -> direct OAuth JSON 400 / 426.
//
// Returns true when the request may proceed, or false after writing the refusal.
func (g *clientProtocolGate) enforceOAuthTokenPreLookup(w http.ResponseWriter, r *http.Request, form url.Values) bool {
	if conflicts := g.conflictingSignals(r, form, ""); len(conflicts) > 0 {
		writeOAuthErrorDescription(w, http.StatusBadRequest, "invalid_request", formatProtocolConflictMessage(conflicts))
		return false
	}
	for i := range g.profiles {
		p := &g.profiles[i]
		if !p.hasSignal(r, form) {
			continue
		}
		if res := p.evaluate(r, p.paramValues(form), false); res.Status != clientProtocolOK {
			res.writeOAuthError(w)
			return false
		}
	}
	return true
}

// enforceOAuthTokenPostLookup enforces the required protocol revision for a
// resolved registered OAuth client strictly before code exchange or
// refresh-token rotation.
//
// Returns true when the request may proceed, or false after writing the refusal.
func (g *clientProtocolGate) enforceOAuthTokenPostLookup(w http.ResponseWriter, r *http.Request, form url.Values, clientID string) bool {
	p := g.profileByClientID(clientID)
	if p == nil {
		return true
	}
	if res := p.evaluate(r, p.paramValues(form), true); res.Status != clientProtocolOK {
		res.writeOAuthError(w)
		return false
	}
	return true
}

// checkPairingExchange validates POST /api/v1/auth/mobile-pairing/exchange
// after Huma schema decoding and strictly before consuming the pairing code:
//  1. Rejects any non-mobile registered profile header combined with a non-nil
//     mobile_protocol_revision JSON body field with RFC 9457 400 invalid_request.
//  2. Enforces the required outpost-mobile protocol revision across the header
//     and/or JSON integer field.
func (g *clientProtocolGate) checkPairingExchange(r *http.Request, bodyRevision *int) *Problem {
	extraClientID := ""
	if bodyRevision != nil {
		extraClientID = auth.ClientIDMobile
	}
	if conflicts := g.conflictingSignals(r, nil, extraClientID); len(conflicts) > 0 {
		return protocolConflictProblem(r, formatProtocolConflictMessage(conflicts))
	}
	p := g.profileByClientID(auth.ClientIDMobile)
	if p == nil {
		panic("httpapi: clientProtocolGate missing outpost-mobile profile")
	}
	if bodyRevision == nil {
		return p.evaluate(r, nil, true).problem(r)
	}
	if *bodyRevision < 0 {
		return clientProtocolResult{
			Profile:      p,
			Status:       clientProtocolInvalid,
			MinRevision:  p.policy().Min,
			ErrorMessage: "invalid " + p.ParamName + ": expected non-negative integer revision",
		}.problem(r)
	}
	return p.evaluate(r, []string{strconv.Itoa(*bodyRevision)}, true).problem(r)
}

// parseProtocolRevision parses a canonical non-negative base-10 integer
// ("0", "1", "2", ...), rejecting leading zeros (except "0"), signs, decimals,
// whitespace, and overflow.
func parseProtocolRevision(raw string) (int, bool) {
	if raw == "" {
		return 0, false
	}
	for i := 0; i < len(raw); i++ {
		if raw[i] < '0' || raw[i] > '9' {
			return 0, false
		}
	}
	v, err := strconv.Atoi(raw)
	if err != nil || v < 0 || strconv.Itoa(v) != raw {
		return 0, false
	}
	return v, true
}

func parseSingleProtocolValues(values []string, label string) (rev int, present bool, errMsg string) {
	if len(values) == 0 {
		return 0, false, ""
	}
	if len(values) > 1 {
		return 0, true, "multiple " + label + " values are not allowed"
	}
	v, ok := parseProtocolRevision(strings.TrimSpace(values[0]))
	if !ok {
		return 0, true, "invalid " + label + ": expected non-negative integer revision"
	}
	return v, true, ""
}

func (res clientProtocolResult) problem(r *http.Request) *Problem {
	var prob *Problem
	switch res.Status {
	case clientProtocolTooOld:
		prob = NewProblem(http.StatusUpgradeRequired, CodeAppTooOld, res.ErrorMessage)
		if res.Profile != nil && res.Profile.SetProblemMinRevision != nil {
			res.Profile.SetProblemMinRevision(prob, res.MinRevision)
		}
	case clientProtocolInvalid:
		prob = NewProblem(http.StatusBadRequest, "invalid_request", res.ErrorMessage)
	default:
		return nil
	}
	if r != nil {
		prob.RequestID = logging.RequestIDFromContext(r.Context())
	}
	return prob.WithHeader("Cache-Control", "no-store")
}

func (res clientProtocolResult) writeOAuthError(w http.ResponseWriter) {
	switch res.Status {
	case clientProtocolTooOld:
		payload := map[string]any{
			"error":             CodeAppTooOld,
			"error_description": res.ErrorMessage,
		}
		if res.Profile != nil && res.Profile.MinRevisionField != "" {
			payload[res.Profile.MinRevisionField] = res.MinRevision
		}
		writeJSON(w, http.StatusUpgradeRequired, payload)
	case clientProtocolInvalid:
		writeOAuthErrorDescription(w, http.StatusBadRequest, "invalid_request", res.ErrorMessage)
	}
}

func (res clientProtocolResult) redirectOAuthError(w http.ResponseWriter, r *http.Request, issuer, redirect, state string) {
	params := url.Values{}
	switch res.Status {
	case clientProtocolTooOld:
		params.Set("error", CodeAppTooOld)
		if res.ErrorMessage != "" {
			params.Set("error_description", res.ErrorMessage)
		}
		if res.MinRevision > 0 && res.Profile != nil && res.Profile.MinRevisionField != "" {
			params.Set(res.Profile.MinRevisionField, strconv.Itoa(res.MinRevision))
		}
	case clientProtocolInvalid:
		params.Set("error", "invalid_request")
		if res.ErrorMessage != "" {
			params.Set("error_description", res.ErrorMessage)
		}
	default:
		return
	}
	if issuer != "" {
		params.Set("iss", issuer)
	}
	if state != "" {
		params.Set("state", state)
	}
	http.Redirect(w, r, appendOAuthRedirectParams(redirect, params), http.StatusFound)
}
