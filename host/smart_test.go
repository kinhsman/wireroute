package main

import (
	"encoding/binary"
	"encoding/json"
	"net"
	"net/http"
	"sync"
	"testing"
	"time"
)

func TestCountryScore(t *testing.T) {
	ms := func(n ...int) (out []time.Duration) {
		for _, v := range n {
			out = append(out, time.Duration(v)*time.Millisecond)
		}
		return
	}
	three := func(n ...int) sample { return sample{times: ms(n...), tries: 3} }
	if got, ok := scoreSample(three(40, 900, 42), 2000, 100, 6); !ok || got != 48 {
		t.Fatalf("middle plus penalty: %d %v", got, ok)
	}
	// One miss counts as the whole wait in the middle, and is charged once more.
	if got, _ := scoreSample(three(40, 50), 2000, 100, 0); got != 150 {
		t.Fatalf("one miss: %d", got)
	}
	if _, ok := scoreSample(three(), 2000, 100, 0); ok {
		t.Fatal("a server that answered nothing was scored")
	}

	members := []string{"a", "b", "c"}
	s := Smart{WaitMs: 2000, MissMs: 100, Penalty: map[string]int{"a": 100}, Backup: []string{"c"}}
	got := map[string]sample{"a": three(36, 36, 36), "b": three(44, 44, 44), "c": three(10, 10, 10)}
	if best := bestServer(members, got, s); best != "b" {
		t.Fatalf("the quickest after penalties is b, and c is only a backup: %q", best)
	}
	if best := bestServer(members, map[string]sample{"c": three(10), "a": three()}, s); best != "c" {
		t.Fatalf("the backup is used when no other answers: %q", best)
	}
	if best := bestServer(members, map[string]sample{"a": three(20, 20, 20), "b": three(120, 120, 120)}, s); best != "a" {
		t.Fatalf("equal scores keep pfRemote's order: %q", best)
	}
	if best := bestServer(members, nil, s); best != "" {
		t.Fatalf("nothing measured: %q", best)
	}
}

type collector struct {
	mu  sync.Mutex
	buf []byte
}

func (c *collector) Write(p []byte) (int, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.buf = append(c.buf, p...)
	return len(p), nil
}

func (c *collector) events() (out []SmartEvent) {
	c.mu.Lock()
	defer c.mu.Unlock()
	for b := c.buf; len(b) >= 4; {
		n := int(binary.LittleEndian.Uint32(b))
		if len(b) < 4+n {
			break
		}
		var m Outgoing
		if json.Unmarshal(b[4:4+n], &m) == nil && m.Event != nil {
			out = append(out, *m.Event)
		}
		b = b[4+n:]
	}
	return
}

type country struct {
	h      *harness
	out    *collector
	cfg    Config
	stopA  func()
	stopB  func()
	checkL net.Listener
}

// newCountry is two fake servers in one SLVPN country that a rule uses. B is
// counted as quicker: A carries a penalty far larger than any test jitter.
func newCountry(t *testing.T, change func(*Config)) *country {
	privA, pubA := genKey(t)
	privB, pubB := genKey(t)
	spA, portA, stopA := fakeServer(t, "A", pubA)
	spB, portB, stopB := fakeServer(t, "B", pubB)
	check, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go func() {
		for {
			c, err := check.Accept()
			if err != nil {
				return
			}
			c.Close()
		}
	}()
	a := serverConf("A", privA, spA, portA)
	b := serverConf("B", privB, spB, portB)
	for _, s := range []*ServerConf{&a, &b} {
		s.DNS, s.CheckSec, s.FailsDown = []string{"10.9.0.1"}, 1, 2
	}
	cfg := Config{
		Servers: []ServerConf{a, b},
		Groups: []Group{{ID: "VN", Name: "Vietnam", Members: []string{"A", "B"}, Smart: &Smart{
			Penalty: map[string]int{"A": 1000}, MissMs: 100, Tries: 3, WaitMs: 1000, HoldSec: 600, CheckTarget: check.Addr().String(),
		}}},
		Rules:        []Rule{{ID: "r1", Pattern: "10.9.0.1", Exact: true, Route: "VN"}},
		DefaultRoute: "direct",
		KillSwitch:   true,
		HoldMs:       100,
	}
	if change != nil {
		change(&cfg)
	}
	out := &collector{}
	m := newManager(&writer{w: out})
	port, err := m.proxy.Listen(0)
	if err != nil {
		t.Fatal(err)
	}
	c := &country{h: &harness{m: m, port: port}, out: out, cfg: cfg, stopA: stopA, stopB: stopB, checkL: check}
	t.Cleanup(func() { m.stopAll(); stopA(); stopB(); check.Close() })
	m.applyConfig(&c.cfg)
	return c
}

// apply sends a changed copy of the config, as the extension does.
func (c *country) apply(change func(*Config, *Smart)) {
	next := c.cfg
	next.Groups = append([]Group(nil), c.cfg.Groups...)
	next.Rules = append([]Rule(nil), c.cfg.Rules...)
	smart := *c.cfg.Groups[0].Smart
	next.Groups[0].Smart = &smart
	change(&next, &smart)
	c.cfg = next
	c.h.m.applyConfig(&next)
}

func (c *country) running() (ids []string) {
	c.h.m.mu.Lock()
	defer c.h.m.mu.Unlock()
	for id := range c.h.m.tunnels {
		ids = append(ids, id)
	}
	return
}

func (c *country) waitEvent(t *testing.T, want SmartEvent) {
	t.Helper()
	deadline := time.Now().Add(20 * time.Second)
	for time.Now().Before(deadline) {
		c.h.m.smartTick()
		for _, e := range c.out.events() {
			if e == want {
				return
			}
		}
		time.Sleep(100 * time.Millisecond)
	}
	t.Fatalf("no event %+v; got %+v", want, c.out.events())
}

func (c *country) wantSite(t *testing.T, code int, body string) {
	t.Helper()
	gotCode, gotBody := c.h.connect(t, "10.9.0.1:80")
	if gotCode != code || gotBody != body {
		t.Fatalf("site: got %d %q, want %d %q", gotCode, gotBody, code, body)
	}
}

func TestCountryPicksOneServerAndMovesWhenItStops(t *testing.T) {
	c := newCountry(t, nil)
	// The very first connection waits for the pick instead of being blocked.
	c.wantSite(t, 200, "via-tunnel B")
	c.waitEvent(t, SmartEvent{Group: "VN", Server: "B", Event: "connected"})
	if got := c.running(); len(got) != 1 || got[0] != "B" {
		t.Fatalf("only the picked server stays connected: %v", got)
	}

	// A new penalty alone never moves a working server.
	c.apply(func(_ *Config, s *Smart) { s.Penalty = map[string]int{"B": 5000} })
	c.h.m.smartTick()
	c.wantSite(t, 200, "via-tunnel B")

	c.stopB()
	c.waitEvent(t, SmartEvent{Group: "VN", Server: "A", From: "B", Event: "moved", Reason: "no_traffic"})
	c.wantSite(t, 200, "via-tunnel A")

	// Nothing left that works: blocked, never sent direct.
	c.stopA()
	c.waitEvent(t, SmartEvent{Group: "VN", From: "A", Event: "failed", Reason: "no_traffic"})
	c.wantSite(t, http.StatusServiceUnavailable, "")
}

func TestCountryKeepsAPickedServer(t *testing.T) {
	c := newCountry(t, nil)
	c.wantSite(t, 200, "via-tunnel B")
	c.apply(func(_ *Config, s *Smart) { s.Pin = "A" })
	c.waitEvent(t, SmartEvent{Group: "VN", Server: "A", From: "B", Event: "moved", Reason: "picked_by_person"})
	c.wantSite(t, 200, "via-tunnel A")

	// The person's choice failing is reported, and the site stays blocked.
	c.stopA()
	c.waitEvent(t, SmartEvent{Group: "VN", Server: "A", Event: "failed", Reason: "no_traffic"})
	c.wantSite(t, http.StatusServiceUnavailable, "")

	// Back to Auto moves to what works.
	c.apply(func(_ *Config, s *Smart) { s.Pin = "" })
	c.waitEvent(t, SmartEvent{Group: "VN", Server: "B", From: "A", Event: "moved", Reason: "picked_by_person"})
	c.wantSite(t, 200, "via-tunnel B")
}

func TestCountryBlamesNoServerWithoutInternet(t *testing.T) {
	c := newCountry(t, nil)
	c.wantSite(t, 200, "via-tunnel B")
	c.checkL.Close() // our own internet is gone
	c.stopB()
	for range 80 {
		c.h.m.smartTick()
		time.Sleep(100 * time.Millisecond)
	}
	for _, e := range c.out.events() {
		if e.Event != "connected" {
			t.Fatalf("blamed a server while offline: %+v", e)
		}
	}
	c.h.m.mu.Lock()
	st := c.h.m.smart["VN"]
	current, held := st.current, len(st.held)
	c.h.m.mu.Unlock()
	if current != "B" || held != 0 {
		t.Fatalf("current %q, held %d", current, held)
	}
}

func TestCountryDisconnectsWhenNoSiteUsesIt(t *testing.T) {
	c := newCountry(t, nil)
	c.wantSite(t, 200, "via-tunnel B")
	pings := c.h.m.pingCountry("VN")
	if len(pings) != 2 || pings[0].PingMs < 1 || pings[1].PingMs < 1 {
		t.Fatalf("pings: %+v", pings)
	}
	if got := c.running(); len(got) != 1 {
		t.Fatalf("measuring left connections behind: %v", got)
	}
	c.apply(func(cfg *Config, _ *Smart) { cfg.Rules = nil })
	c.waitEvent(t, SmartEvent{Group: "VN", Server: "B", Event: "disconnected"})
	if got := c.running(); len(got) != 0 {
		t.Fatalf("still connected: %v", got)
	}
}

func TestCountryDropsAServerThatLeft(t *testing.T) {
	c := newCountry(t, nil)
	c.wantSite(t, 200, "via-tunnel B")
	// A WireGuard server ignores a second hello from one key within 20 ms.
	time.Sleep(100 * time.Millisecond)
	c.apply(func(cfg *Config, _ *Smart) { cfg.Groups[0].Members = []string{"A"}; cfg.Servers = cfg.Servers[:1] })
	c.waitEvent(t, SmartEvent{Group: "VN", Server: "A", From: "B", Event: "moved", Reason: "server_gone"})
	c.wantSite(t, 200, "via-tunnel A")

	// Signed out: the country is empty and the site is blocked.
	c.apply(func(cfg *Config, _ *Smart) { cfg.Groups[0].Members = nil; cfg.Servers = nil })
	c.h.m.smartTick()
	time.Sleep(300 * time.Millisecond)
	c.wantSite(t, http.StatusServiceUnavailable, "")
}
