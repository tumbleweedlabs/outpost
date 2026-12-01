package mail

import "strings"

const (
	// ProviderGmail connects a Gmail IMAP/SMTP account (Google saves sent mail automatically).
	ProviderGmail = "gmail"
	// ProviderMicrosoft365 connects a Microsoft 365 / Exchange Online account (Exchange saves sent mail automatically).
	ProviderMicrosoft365 = "microsoft365"
	// ProviderFastmail connects a Fastmail IMAP/SMTP account (Fastmail saves sent mail automatically).
	ProviderFastmail = "fastmail"
	// ProviderICloud connects an Apple iCloud Mail account.
	ProviderICloud = "icloud"
	// ProviderGeneric connects any standard IMAP/SMTP mail server.
	ProviderGeneric = "generic"
	// ProviderPOP3 is the POP3/SMTP preset (disabled until POP3 sync lands in #329).
	ProviderPOP3 = "pop3"

	// RecommendedAuthOAuth indicates the provider recommends or requires OAuth sign-in.
	RecommendedAuthOAuth = "oauth"
	// RecommendedAuthAppPassword indicates the provider requires a generated app password.
	RecommendedAuthAppPassword = "app_password"
	// RecommendedAuthPassword indicates a standard username/password or optional app password.
	RecommendedAuthPassword = "password"

	protocolPOP3 = "pop3"
)

// ProviderPreset defines the default server, port, transport security, sign-in
// guidance, and sent-mail behavior for a mail provider in the onboarding picker.
type ProviderPreset struct {
	ID                  string `json:"id" enum:"gmail,microsoft365,fastmail,icloud,generic,pop3"`
	Name                string `json:"name"`
	Protocol            string `json:"protocol" enum:"imap,pop3"`
	Enabled             bool   `json:"enabled"`
	DisabledReason      string `json:"disabled_reason,omitempty"`
	IncomingHost        string `json:"incoming_host,omitempty"`
	IncomingPort        int    `json:"incoming_port,omitempty"`
	IncomingSecurity    string `json:"incoming_security,omitempty" enum:"tls,starttls,local_bridge"`
	SMTPHost            string `json:"smtp_host,omitempty"`
	SMTPPort            int    `json:"smtp_port,omitempty"`
	SMTPSecurity        string `json:"smtp_security,omitempty" enum:"tls,starttls,local_bridge"`
	RecommendedAuth     string `json:"recommended_auth" enum:"oauth,app_password,password"`
	AppPasswordRequired bool   `json:"app_password_required"`
	AuthGuidance        string `json:"auth_guidance"`
	SavesSentMail       bool   `json:"saves_sent_mail" doc:"True when the provider automatically stores sent messages in Sent so Outpost skips appending a duplicate copy."`
}

var providerPresets = []ProviderPreset{
	{
		ID:                  ProviderGmail,
		Name:                "Gmail",
		Protocol:            protocolIMAP,
		Enabled:             true,
		IncomingHost:        "imap.gmail.com",
		IncomingPort:        993,
		IncomingSecurity:    SecurityTLS,
		SMTPHost:            "smtp.gmail.com",
		SMTPPort:            465,
		SMTPSecurity:        SecurityTLS,
		RecommendedAuth:     RecommendedAuthOAuth,
		AppPasswordRequired: true,
		AuthGuidance:        "Sign in with Google when your Admin has set it up. Otherwise turn on 2-Step Verification in your Google Account and create an App Password for Mail, using your full Gmail address as the username.",
		SavesSentMail:       true,
	},
	{
		ID:                  ProviderMicrosoft365,
		Name:                "Microsoft 365",
		Protocol:            protocolIMAP,
		Enabled:             true,
		IncomingHost:        "outlook.office365.com",
		IncomingPort:        993,
		IncomingSecurity:    SecurityTLS,
		SMTPHost:            "smtp.office365.com",
		SMTPPort:            587,
		SMTPSecurity:        SecurityStartTLS,
		RecommendedAuth:     RecommendedAuthOAuth,
		AppPasswordRequired: false,
		AuthGuidance:        "Microsoft 365 and Outlook.com need Sign in with Microsoft for IMAP and SMTP, which your Admin sets up once for the Instance. Server settings are pre-filled below.",
		SavesSentMail:       true,
	},
	{
		ID:                  ProviderFastmail,
		Name:                "Fastmail",
		Protocol:            protocolIMAP,
		Enabled:             true,
		IncomingHost:        "imap.fastmail.com",
		IncomingPort:        993,
		IncomingSecurity:    SecurityTLS,
		SMTPHost:            "smtp.fastmail.com",
		SMTPPort:            465,
		SMTPSecurity:        SecurityTLS,
		RecommendedAuth:     RecommendedAuthAppPassword,
		AppPasswordRequired: true,
		AuthGuidance:        "Requires a Fastmail app password. In Fastmail, open Settings → Privacy & Security → Integrations → App passwords and create one with IMAP and SMTP access. Use your Fastmail email address as the username.",
		SavesSentMail:       true,
	},
	{
		ID:                  ProviderICloud,
		Name:                "iCloud",
		Protocol:            protocolIMAP,
		Enabled:             true,
		IncomingHost:        "imap.mail.me.com",
		IncomingPort:        993,
		IncomingSecurity:    SecurityTLS,
		SMTPHost:            "smtp.mail.me.com",
		SMTPPort:            587,
		SMTPSecurity:        SecurityStartTLS,
		RecommendedAuth:     RecommendedAuthAppPassword,
		AppPasswordRequired: true,
		AuthGuidance:        "Requires an Apple app-specific password. Sign in at account.apple.com, open Sign-In and Security → App-Specific Passwords, and generate a password for Outpost. Use your Apple Account email as the username.",
		SavesSentMail:       false,
	},
	{
		ID:                  ProviderGeneric,
		Name:                "Generic IMAP/SMTP",
		Protocol:            protocolIMAP,
		Enabled:             true,
		IncomingHost:        "",
		IncomingPort:        993,
		IncomingSecurity:    SecurityTLS,
		SMTPHost:            "",
		SMTPPort:            465,
		SMTPSecurity:        SecurityTLS,
		RecommendedAuth:     RecommendedAuthPassword,
		AppPasswordRequired: false,
		AuthGuidance:        "Enter the IMAP and optional SMTP server settings from your mail provider. Use an app password if your provider has two-factor authentication enabled.",
		SavesSentMail:       false,
	},
	{
		ID:                  ProviderPOP3,
		Name:                "POP3/SMTP",
		Protocol:            protocolPOP3,
		Enabled:             true,
		IncomingHost:        "",
		IncomingPort:        995,
		IncomingSecurity:    SecurityTLS,
		SMTPHost:            "",
		SMTPPort:            465,
		SMTPSecurity:        SecurityTLS,
		RecommendedAuth:     RecommendedAuthPassword,
		AppPasswordRequired: false,
		AuthGuidance:        "Enter the POP3 and SMTP server settings from your mail provider. Outpost downloads your mail and keeps it in its own folders; Settings → Mail chooses whether it stays on the server. Use an app password if your provider has two-factor authentication enabled.",
		SavesSentMail:       false,
	},
}

// ProviderPresets returns a fresh copy of the ordered provider preset list.
func ProviderPresets() []ProviderPreset {
	out := make([]ProviderPreset, len(providerPresets))
	copy(out, providerPresets)
	return out
}

// LookupProviderPreset returns the preset matching id (case-insensitive).
func LookupProviderPreset(id string) (ProviderPreset, bool) {
	norm := strings.ToLower(strings.TrimSpace(id))
	for _, p := range providerPresets {
		if p.ID == norm {
			return p, true
		}
	}
	return ProviderPreset{}, false
}
