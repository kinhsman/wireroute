package main

// Version is reported to the extension on hello so the UI can show it and
// warn when the extension and helper drift apart.
const Version = "2.0.0"

// Route values. Anything else is a server ID.
const (
	RouteDirect = "direct"
)

// ServerConf is one WireGuard server ("peer") as the extension stores it.
// Keys are base64, exactly as they appear in a .conf file.
type ServerConf struct {
	ID           string   `json:"id"`
	Name         string   `json:"name"`
	PrivateKey   string   `json:"privateKey"`
	Addresses    []string `json:"addresses"`
	DNS          []string `json:"dns"`
	MTU          int      `json:"mtu"`
	PublicKey    string   `json:"publicKey"`
	PresharedKey string   `json:"presharedKey"`
	Endpoint     string   `json:"endpoint"`
	AllowedIPs   []string `json:"allowedIPs"`
	Keepalive    int      `json:"keepalive"`
	// Set for SLVPN servers from pfRemote's rules; 0 keeps the built-in timings.
	CheckSec  int `json:"checkSec,omitempty"`  // seconds between health knocks
	FailsDown int `json:"failsDown,omitempty"` // missed knocks in a row that mean down
}

// Rule sends a site (and, unless Exact, all its subdomains) through Route.
type Rule struct {
	ID      string `json:"id"`
	Pattern string `json:"pattern"`
	Exact   bool   `json:"exact"`
	Route   string `json:"route"`
}

// Group is a set of servers a site can use; connections take the first one
// that's up, so if it dies the site moves to the next. With Fastest set they
// take the quickest one that's up instead (see pickFastest).
type Group struct {
	ID      string   `json:"id"`
	Name    string   `json:"name"`
	Members []string `json:"members"`
	Fastest bool     `json:"fastest,omitempty"`
	// Smart marks an SLVPN country: one server at a time (smart.go).
	Smart *Smart `json:"smart,omitempty"`
}

// Smart is how an SLVPN country picks its server. The numbers come from
// pfRemote, so the TV app and this helper pick alike.
type Smart struct {
	Pin         string         `json:"pin,omitempty"`         // the server the person chose; "" is Auto
	Backup      []string       `json:"backup,omitempty"`      // used only when no other works
	Penalty     map[string]int `json:"penalty,omitempty"`     // server ID -> ms counted against it
	MissMs      int            `json:"missMs,omitempty"`      // added for each unanswered try
	HoldSec     int            `json:"holdSec,omitempty"`     // how long a failed server is left alone
	Tries       int            `json:"tries,omitempty"`       // knocks per measurement
	WaitMs      int            `json:"waitMs,omitempty"`      // longest wait for one knock
	CheckTarget string         `json:"checkTarget,omitempty"` // reached directly to tell our own internet is up
}

// SmartStatus is where an SLVPN country stands, for the popup.
type SmartStatus struct {
	Group   string `json:"group"`
	Server  string `json:"server,omitempty"` // "" while picking or when none works
	Picking bool   `json:"picking,omitempty"`
	Failed  bool   `json:"failed,omitempty"` // the last pick found nothing that works
}

// SmartEvent is something pfRemote wants to hear about, passed on by the
// extension. It never says anything about sites.
type SmartEvent struct {
	Group  string `json:"group"`
	Server string `json:"server,omitempty"`
	From   string `json:"from,omitempty"`
	Event  string `json:"event"` // connected | moved | failed | disconnected
	Reason string `json:"reason,omitempty"`
}

// Ping is one server's measured round trip; -1 means no answer.
type Ping struct {
	Server string `json:"server"`
	PingMs int    `json:"pingMs"`
}

// Config is the whole routing picture. The extension sends it on every change.
type Config struct {
	Servers      []ServerConf      `json:"servers"`
	Groups       []Group           `json:"groups"`
	Rules        []Rule            `json:"rules"`
	Learned      map[string]string `json:"learned"` // host -> rule ID
	DefaultRoute string            `json:"defaultRoute"`
	KillSwitch   bool              `json:"killSwitch"`
	LanDirect    bool              `json:"lanDirect"`
	HoldMs       int               `json:"holdMs"`
}

// Incoming is any message from the extension.
type Incoming struct {
	ID     int      `json:"id,omitempty"`
	Cmd    string   `json:"cmd"`
	Port   int      `json:"port,omitempty"`
	Config *Config  `json:"config,omitempty"`
	Host   string   `json:"host,omitempty"`
	Rule   string   `json:"rule,omitempty"`
	Server string   `json:"server,omitempty"`
	Hosts  []string `json:"hosts,omitempty"`
	Group  string   `json:"group,omitempty"` // measure
	Apply  bool     `json:"apply,omitempty"` // update: install what is newer
}

// Explained is how one host is routed right now, for the popup.
type Explained struct {
	Host  string `json:"host"`
	Route string `json:"route"`
	Why   string `json:"why"`
	Rule  string `json:"rule,omitempty"`
	Via   string `json:"via,omitempty"` // server a group would use right now
}

// TunnelStatus is what the UI shows for one server.
type TunnelStatus struct {
	Server        string `json:"server"`
	State         string `json:"state"` // starting | up | down | error
	Error         string `json:"error,omitempty"`
	LastHandshake int64  `json:"lastHandshake,omitempty"` // unix seconds
	RxBytes       int64  `json:"rxBytes"`
	TxBytes       int64  `json:"txBytes"`
	Relay         bool   `json:"relay,omitempty"`  // connections go through the server's relay
	PingMs        int    `json:"pingMs,omitempty"` // round trip through the server; 0 = not measured
	Since         int64  `json:"since,omitempty"`  // unix seconds the state last changed
}

// Outgoing is any message to the extension. ID echoes the request it answers;
// events (type "tunnel") carry no ID.
type Outgoing struct {
	ID      int            `json:"id,omitempty"`
	Type    string         `json:"type"`
	Error   string         `json:"error,omitempty"`
	Version string         `json:"version,omitempty"`
	Port    int            `json:"port,omitempty"`
	Tunnels []TunnelStatus `json:"tunnels,omitempty"`
	Tunnel  *TunnelStatus  `json:"tunnel,omitempty"`
	IP      string         `json:"ip,omitempty"`
	Loc     string         `json:"loc,omitempty"`
	// DirectIP is your own address, so the UI can warn when a server comes
	// out onto the internet as you.
	DirectIP string      `json:"directIP,omitempty"`
	Recent   []Decision  `json:"recent,omitempty"`
	Routes   []Explained `json:"routes,omitempty"`

	AppServer string        `json:"appServer,omitempty"` // the SLVPN address this was installed from
	Smart     []SmartStatus `json:"smart,omitempty"`
	Event     *SmartEvent   `json:"event,omitempty"`
	Pings     []Ping        `json:"pings,omitempty"`
	Update    *UpdateStatus `json:"update,omitempty"`
}
