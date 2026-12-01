package mail

import (
	"strconv"

	"github.com/emersion/go-sasl"
)

// SASL mechanism names for signing in with an OAuth access token.
const (
	saslXOAuth2     = "XOAUTH2"
	saslOAuthBearer = sasl.OAuthBearer
)

// oauthSASLClient signs in to IMAP or SMTP with an OAuth access token, using
// OAUTHBEARER (RFC 7628) or Google's and Microsoft's XOAUTH2.
//
// A server that refuses the token sends a JSON error as a challenge and waits
// for one more client line before it answers NO (IMAP) or 535 (SMTP). The
// client sends the reply each mechanism asks for, so the connection stays
// usable and the refusal arrives as an ordinary status response. refused
// records that the server sent that challenge.
type oauthSASLClient struct {
	mech     string
	username string
	token    string
	host     string
	port     int
	refused  bool
}

func newOAuthSASLClient(mech, username, token, host string, port int) *oauthSASLClient {
	return &oauthSASLClient{mech: mech, username: username, token: token, host: host, port: port}
}

func (c *oauthSASLClient) Start() (string, []byte, error) {
	if c.mech == saslOAuthBearer {
		// gs2-header "n,a=<user>," then key/value pairs split by 0x01.
		ir := "n,a=" + saslName(c.username) + ","
		if c.host != "" {
			ir += "\x01host=" + c.host
		}
		if c.port != 0 {
			ir += "\x01port=" + strconv.Itoa(c.port)
		}
		return c.mech, []byte(ir + "\x01auth=Bearer " + c.token + "\x01\x01"), nil
	}
	return saslXOAuth2, []byte("user=" + c.username + "\x01auth=Bearer " + c.token + "\x01\x01"), nil
}

func (c *oauthSASLClient) Next([]byte) ([]byte, error) {
	c.refused = true
	if c.mech == saslOAuthBearer {
		// RFC 7628 §3.2.3: the client answers an error with a lone 0x01.
		return []byte{0x01}, nil
	}
	// XOAUTH2 answers the error with an empty response.
	return []byte{}, nil
}

// saslName escapes "," and "=" in a gs2 authzid (RFC 5801 §4).
func saslName(name string) string {
	out := make([]byte, 0, len(name))
	for i := 0; i < len(name); i++ {
		switch name[i] {
		case ',':
			out = append(out, "=2C"...)
		case '=':
			out = append(out, "=3D"...)
		default:
			out = append(out, name[i])
		}
	}
	return string(out)
}

// pickOAuthMechanism prefers OAUTHBEARER, the standard, and falls back to
// XOAUTH2, which Microsoft 365 offers alone. It returns "" when the server
// offers neither.
func pickOAuthMechanism(supports func(string) bool) string {
	switch {
	case supports(saslOAuthBearer):
		return saslOAuthBearer
	case supports(saslXOAuth2):
		return saslXOAuth2
	default:
		return ""
	}
}
