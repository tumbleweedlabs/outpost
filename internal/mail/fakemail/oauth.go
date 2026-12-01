package fakemail

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-sasl"
	"github.com/emersion/go-smtp"
)

// OAuth sign-in, as Gmail and Microsoft 365 offer it: OAUTHBEARER (RFC 7628)
// and XOAUTH2. A server started with Options.OAuthMechanisms offers them over
// IMAP and SMTP, and an Account accepts the one access token SetAccessToken
// gave it. The framing is checked strictly, so a client that frames a
// mechanism wrongly fails here as it would at the provider.

// Mechanism names for Options.OAuthMechanisms.
const (
	MechOAuthBearer = sasl.OAuthBearer
	MechXOAuth2     = "XOAUTH2"
)

// errTokenRefused marks a sign-in whose access token the account does not
// accept, which the mechanisms answer with an error challenge.
var errTokenRefused = errors.New("fakemail: access token refused")

// SetAccessToken sets the one OAuth access token the account accepts over
// IMAP and SMTP from now on, as a provider issuing a new token would. An empty
// token refuses every OAuth sign-in, as a revoked grant does.
func (a *Account) SetAccessToken(token string) {
	a.auth.mu.Lock()
	defer a.auth.mu.Unlock()
	a.auth.accessToken = token
}

// OAuthTokensSeen lists the access tokens OAuth sign-ins presented, over IMAP
// and SMTP, oldest first, accepted or not.
func (a *Account) OAuthTokensSeen() []string {
	a.auth.mu.Lock()
	defer a.auth.mu.Unlock()
	return slices.Clone(a.auth.tokensSeen)
}

// checkToken counts the attempt like a password sign-in and returns the
// backend password to sign in with, or why the token is refused. A forced
// IMAP failure (FailLogins) applies to IMAP only, as for passwords.
func (a *Account) checkToken(token string, overSMTP bool) (string, error) {
	a.auth.mu.Lock()
	defer a.auth.mu.Unlock()
	a.auth.tokensSeen = append(a.auth.tokensSeen, token)
	if overSMTP {
		a.auth.smtpTries++
	} else {
		a.auth.attempts++
		if a.auth.failure != nil {
			resp := *a.auth.failure
			return "", &resp
		}
	}
	if a.auth.accessToken == "" || token != a.auth.accessToken {
		return "", errTokenRefused
	}
	return a.auth.memPassword, nil
}

func (s *Server) offersOAuth(mech string) bool {
	return slices.Contains(s.opts.OAuthMechanisms, mech)
}

// SASLFramingErrors lists every badly framed OAuth exchange the server saw,
// over IMAP and SMTP. A client can hide a framing error behind an ordinary
// refusal, so a test checks this list is empty.
func (s *Server) SASLFramingErrors() []string {
	s.saslMu.Lock()
	defer s.saslMu.Unlock()
	return slices.Clone(s.saslErrors)
}

func (s *Server) recordFramingError(detail string) {
	s.saslMu.Lock()
	defer s.saslMu.Unlock()
	s.saslErrors = append(s.saslErrors, detail)
}

// oauthServer is the server side of one OAUTHBEARER or XOAUTH2 exchange.
type oauthServer struct {
	mech string
	// signIn checks the token; errTokenRefused sends the error challenge.
	signIn func(username, token string) error
	// refusal is the protocol's answer to a refused token, sent after the
	// client acknowledges the error challenge.
	refusal error
	// malformed builds the protocol's answer to a badly framed message.
	malformed func(detail string) error

	started bool
	refused bool
}

func (o *oauthServer) Next(resp []byte) ([]byte, bool, error) {
	if o.refused {
		o.refused = false
		// RFC 7628 §3.2.3: the client answers the error with a lone 0x01.
		// XOAUTH2 clients answer with an empty response.
		want := []byte{0x01}
		if o.mech == MechXOAuth2 {
			want = []byte{}
		}
		if !bytes.Equal(resp, want) {
			return nil, true, o.malformed(fmt.Sprintf("%s error challenge answered with %q", o.mech, resp))
		}
		return nil, true, o.refusal
	}
	if o.started {
		return nil, true, o.malformed("unexpected client response")
	}
	if resp == nil {
		// No initial response: ask for one.
		return []byte{}, false, nil
	}
	o.started = true
	var username, token string
	var err error
	if o.mech == MechXOAuth2 {
		username, token, err = parseXOAuth2(resp)
	} else {
		username, token, err = parseOAuthBearer(resp)
	}
	if err != nil {
		return nil, true, o.malformed(err.Error())
	}
	if err := o.signIn(username, token); err != nil {
		if !errors.Is(err, errTokenRefused) {
			return nil, true, err
		}
		o.refused = true
		challenge, _ := json.Marshal(map[string]string{"status": "401", "schemes": "bearer", "scope": "mail"})
		return challenge, false, nil
	}
	return nil, true, nil
}

// parseOAuthBearer reads "n,a=<user>,^Ahost=..^Aport=..^Aauth=Bearer <token>^A^A".
func parseOAuthBearer(resp []byte) (username, token string, err error) {
	s := string(resp)
	rest, ok := strings.CutPrefix(s, "n,a=")
	if !ok {
		return "", "", errors.New(`OAUTHBEARER must start with the gs2 header "n,a=<user>,"`)
	}
	authzid, kvs, ok := strings.Cut(rest, ",")
	if !ok || authzid == "" {
		return "", "", errors.New("OAUTHBEARER gs2 header has no user")
	}
	username = strings.NewReplacer("=2C", ",", "=3D", "=").Replace(authzid)
	if !strings.HasPrefix(kvs, "\x01") || !strings.HasSuffix(kvs, "\x01\x01") {
		return "", "", errors.New("OAUTHBEARER key/value pairs must be framed by 0x01 and end with 0x01 0x01")
	}
	for _, kv := range strings.Split(strings.TrimSuffix(strings.TrimPrefix(kvs, "\x01"), "\x01\x01"), "\x01") {
		key, value, ok := strings.Cut(kv, "=")
		if !ok {
			return "", "", fmt.Errorf("OAUTHBEARER pair %q has no '='", kv)
		}
		switch key {
		case "host", "port":
		case "auth":
			scheme, tok, ok := strings.Cut(value, " ")
			if !ok || !strings.EqualFold(scheme, "Bearer") || tok == "" {
				return "", "", errors.New(`OAUTHBEARER auth must be "Bearer <token>"`)
			}
			token = tok
		default:
			return "", "", fmt.Errorf("OAUTHBEARER has unknown key %q", key)
		}
	}
	if token == "" {
		return "", "", errors.New("OAUTHBEARER has no auth pair")
	}
	return username, token, nil
}

// parseXOAuth2 reads "user=<user>^Aauth=Bearer <token>^A^A".
func parseXOAuth2(resp []byte) (username, token string, err error) {
	parts := strings.Split(string(resp), "\x01")
	if len(parts) != 4 || parts[2] != "" || parts[3] != "" {
		return "", "", errors.New(`XOAUTH2 must be "user=<user>^Aauth=Bearer <token>^A^A"`)
	}
	username, ok := strings.CutPrefix(parts[0], "user=")
	if !ok || username == "" {
		return "", "", errors.New("XOAUTH2 has no user")
	}
	token, ok = strings.CutPrefix(parts[1], "auth=Bearer ")
	if !ok || token == "" {
		return "", "", errors.New(`XOAUTH2 auth must be "Bearer <token>"`)
	}
	return username, token, nil
}

// AuthenticateMechanisms implements imapserver.SessionSASL: PLAIN, as the
// default server offers, plus the configured OAuth mechanisms.
func (s *serverSession) AuthenticateMechanisms() []string {
	return append([]string{sasl.Plain}, s.server.opts.OAuthMechanisms...)
}

// Authenticate implements imapserver.SessionSASL.
func (s *serverSession) Authenticate(mech string) (sasl.Server, error) {
	if mech == sasl.Plain {
		return sasl.NewPlainServer(func(identity, username, password string) error {
			if identity != "" && identity != username {
				return &imap.Error{Type: imap.StatusResponseTypeNo, Code: imap.ResponseCodeAuthorizationFailed, Text: "SASL identity not supported"}
			}
			return s.Login(username, password)
		}), nil
	}
	if !s.server.offersOAuth(mech) {
		return nil, &imap.Error{Type: imap.StatusResponseTypeNo, Text: "SASL mechanism not supported"}
	}
	return &oauthServer{
		mech: mech,
		signIn: func(username, token string) error {
			acct := s.server.Account(username)
			if acct == nil {
				return errTokenRefused
			}
			memPassword, err := acct.checkToken(token, false)
			if err != nil {
				return err
			}
			return s.signIn(username, memPassword)
		},
		refusal: &imap.Error{Type: imap.StatusResponseTypeNo, Code: imap.ResponseCodeAuthenticationFailed, Text: "Invalid credentials"},
		malformed: func(detail string) error {
			s.server.recordFramingError("IMAP " + detail)
			return &imap.Error{Type: imap.StatusResponseTypeBad, Text: detail}
		},
	}, nil
}

func (s *smtpSession) oauth(mech string) sasl.Server {
	return &oauthServer{
		mech: mech,
		signIn: func(username, token string) error {
			acct := s.server.Account(username)
			if acct == nil {
				return errTokenRefused
			}
			if _, err := acct.checkToken(token, true); err != nil {
				return err
			}
			s.username = username
			return nil
		},
		refusal: smtp.ErrAuthFailed,
		malformed: func(detail string) error {
			s.server.recordFramingError("SMTP " + detail)
			return &smtp.SMTPError{Code: 501, EnhancedCode: smtp.EnhancedCode{5, 5, 2}, Message: detail}
		},
	}
}
