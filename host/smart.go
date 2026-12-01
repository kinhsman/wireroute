package main

// SLVPN countries are "smart" groups. Unlike your own groups, which keep every
// member connected, a country connects one server at a time: it picks the one
// with the lowest ping plus what pfRemote counts against it (crowded, lately
// failing), and stays on it until it stops working. The TV app picks the same
// way (Pick.kt and Engine.kt in pfRemote).

import (
	"context"
	"net"
	"slices"
	"sort"
	"sync"
	"time"
)

const (
	retryFailed   = 60 * time.Second // a country with nothing working tries again
	retryNetwork  = 5 * time.Second  // our own internet is down: look again soon
	smartEvery    = 2 * time.Second
	dialPickWait  = 12 * time.Second
	measureFresh  = 60 * time.Second // a popup measurement is reused this long
	defaultTries  = 3
	defaultWaitMs = 2000
	defaultHold   = 600
	defaultTarget = "1.1.1.1"
)

// sample is the answered round trips out of tries knocks.
type sample struct {
	times []time.Duration
	tries int
}

// scoreSample is the middle time over all tries (an unanswered one counts as
// the whole wait), plus missMs for each unanswered try, plus the penalty.
// false: it answered nothing and is not to be picked.
func scoreSample(s sample, waitMs, missMs, penalty int) (int, bool) {
	if len(s.times) == 0 {
		return 0, false
	}
	all := make([]int, 0, s.tries)
	for _, t := range s.times {
		all = append(all, int(t/time.Millisecond))
	}
	misses := max(s.tries-len(s.times), 0)
	for range misses {
		all = append(all, waitMs)
	}
	sort.Ints(all)
	return all[len(all)/2] + misses*missMs + penalty, true
}

// bestServer is the member with the lowest score. A Backup server is picked
// only when no other answered; equal scores keep pfRemote's order.
func bestServer(members []string, samples map[string]sample, s Smart) string {
	best, bestScore, bestBackup := "", 0, false
	for _, id := range members {
		sm, ok := samples[id]
		if !ok {
			continue
		}
		score, ok := scoreSample(sm, s.WaitMs, s.MissMs, s.Penalty[id])
		if !ok {
			continue
		}
		backup := slices.Contains(s.Backup, id)
		if best == "" || (bestBackup && !backup) || (bestBackup == backup && score < bestScore) {
			best, bestScore, bestBackup = id, score, backup
		}
	}
	return best
}

func (s Smart) withDefaults() Smart {
	if s.Tries <= 0 {
		s.Tries = defaultTries
	}
	if s.WaitMs <= 0 {
		s.WaitMs = defaultWaitMs
	}
	if s.HoldSec <= 0 {
		s.HoldSec = defaultHold
	}
	if s.CheckTarget == "" {
		s.CheckTarget = defaultTarget
	}
	return s
}

// networkWorks reports whether the normal connection reaches the check
// address, so no server is blamed while our own internet is down.
func networkWorks(target string) bool {
	targets := []string{target}
	if _, _, err := net.SplitHostPort(target); err != nil {
		targets = []string{net.JoinHostPort(target, "443"), net.JoinHostPort(target, "53")}
	}
	for _, t := range targets {
		c, err := net.DialTimeout("tcp", t, 2*time.Second)
		if err == nil {
			c.Close()
			return true
		}
	}
	return false
}

// sample knocks on the server a few times through the tunnel.
func (t *Tunnel) sample(tries int, wait time.Duration) sample {
	s := sample{tries: tries}
	if t.probeAddr == "" {
		// Nothing to knock on: the handshake is the only sign of life.
		began := time.Now()
		ctx, cancel := context.WithTimeout(context.Background(), wait)
		defer cancel()
		t.waitHandshake(ctx)
		if hs, _, _ := t.readStats(); hs > 0 {
			s.times, s.tries = []time.Duration{time.Since(began)}, 1
		}
		return s
	}
	for range tries {
		if alive, _, took := t.knock(wait); alive {
			s.times = append(s.times, took)
		}
	}
	return s
}

// smartState is one country in use.
type smartState struct {
	current  string
	pin      string        // the pin the current choice was made under
	done     chan struct{} // non-nil while picking; closed when that ends
	held     map[string]heldServer
	nextTry  time.Time
	failed   bool // the last pick found nothing that works
	saidDown bool // a picked server's failure was already reported
}

type heldServer struct{ until, retryAt time.Time }

func (m *manager) smartLoop() {
	for range time.Tick(smartEvery) {
		m.smartTick()
	}
}

// usedGroups is every route some rule or the default points at.
func usedRoutes(c *Config) map[string]bool {
	used := map[string]bool{c.DefaultRoute: true}
	for _, r := range c.Rules {
		used[r.Route] = true
	}
	return used
}

// effectiveLocked is the config the tunnels and the proxy run: a country holds
// only the server picked for it.
func (m *manager) effectiveLocked() *Config {
	if m.cfg == nil {
		return nil
	}
	eff := *m.cfg
	eff.Groups = make([]Group, len(m.cfg.Groups))
	for i, g := range m.cfg.Groups {
		if g.Smart != nil {
			g.Members = nil
			g.Fastest = false
			if st := m.smart[g.ID]; st != nil && st.current != "" {
				g.Members = []string{st.current}
			}
		}
		eff.Groups[i] = g
	}
	return &eff
}

func (m *manager) smartGroupLocked(id string) (Group, bool) {
	if m.cfg != nil {
		for _, g := range m.cfg.Groups {
			if g.ID == id && g.Smart != nil {
				return g, true
			}
		}
	}
	return Group{}, false
}

func (m *manager) serverLocked(id string) (ServerConf, bool) {
	if m.cfg != nil {
		for _, s := range m.cfg.Servers {
			if s.ID == id {
				return s, true
			}
		}
	}
	return ServerConf{}, false
}

// pickingFor is the proxy's question: is a server on its way for this route?
func (m *manager) pickingFor(route string) <-chan struct{} {
	m.mu.Lock()
	defer m.mu.Unlock()
	if st := m.smart[route]; st != nil && st.done != nil {
		return st.done
	}
	return nil
}

// smartTick starts whatever is due: a first pick, a retry, a move off a server
// that stopped working, a switch the person asked for. It also forgets
// countries no site uses any more.
func (m *manager) smartTick() {
	var events []SmartEvent
	changed := false
	m.mu.Lock()
	if m.cfg == nil {
		m.mu.Unlock()
		return
	}
	used := usedRoutes(m.cfg)
	for id, st := range m.smart {
		if _, ok := m.smartGroupLocked(id); !ok || !used[id] {
			if st.current != "" {
				events = append(events, SmartEvent{Group: id, Server: st.current, Event: "disconnected"})
			}
			if st.done != nil {
				close(st.done)
				st.done = nil
			}
			delete(m.smart, id)
			changed = true
		}
	}
	now := time.Now()
	for _, g := range m.cfg.Groups {
		if g.Smart == nil || !used[g.ID] {
			continue
		}
		st := m.smart[g.ID]
		if st == nil {
			st = &smartState{held: map[string]heldServer{}, pin: g.Smart.Pin}
			m.smart[g.ID] = st
			changed = true
		}
		if st.done != nil {
			continue // one pick at a time
		}
		pin := ""
		if slices.Contains(g.Members, g.Smart.Pin) {
			pin = g.Smart.Pin
		}
		repin := st.pin != pin
		st.pin = pin
		switch {
		case st.current != "" && !slices.Contains(g.Members, st.current):
			from := st.current
			st.current = ""
			changed = true
			m.startPickLocked(g.ID, st, from, "server_gone")
		case pin != "" && st.current != pin:
			why := ""
			if repin {
				why = "picked_by_person"
			}
			st.failed, st.nextTry = false, time.Time{}
			m.startPickLocked(g.ID, st, st.current, why)
		case repin && pin == "":
			// Back to Auto: pick afresh. The server in use carries on meanwhile.
			st.failed, st.nextTry = false, time.Time{}
			m.startPickLocked(g.ID, st, st.current, "picked_by_person")
		case st.current == "":
			if len(g.Members) > 0 && !now.Before(st.nextTry) {
				m.startPickLocked(g.ID, st, "", "")
			}
		default:
			t := m.tunnels[st.current]
			_, broken := m.failures[st.current]
			down := broken || (t != nil && t.State() == "down")
			if !down {
				st.saidDown = false
				continue
			}
			if now.Before(st.nextTry) {
				continue
			}
			reason := "no_traffic"
			if broken {
				reason = "config_rejected"
			}
			if st.pin == st.current {
				// The person chose this one: stay on it, but say it failed.
				if !st.saidDown {
					st.nextTry = now.Add(retryNetwork)
					go m.reportPinned(g.ID, st.current, reason, g.Smart.withDefaults().CheckTarget)
				}
				continue
			}
			m.startMoveLocked(g.ID, st, reason)
		}
	}
	m.mu.Unlock()
	for i := range events {
		m.out.send(Outgoing{Type: "smart", Event: &events[i]})
	}
	if changed {
		m.syncTunnels()
		m.sendSmart()
	}
}

func (m *manager) reportPinned(group, server, reason, target string) {
	if !networkWorks(target) {
		return
	}
	m.mu.Lock()
	st := m.smart[group]
	say := st != nil && st.current == server && !st.saidDown
	if say {
		st.saidDown = true
	}
	m.mu.Unlock()
	if say {
		m.out.send(Outgoing{Type: "smart", Event: &SmartEvent{Group: group, Server: server, Event: "failed", Reason: reason}})
	}
}

// startMoveLocked leaves a server that stopped working, once our own internet
// is shown to be fine.
func (m *manager) startMoveLocked(group string, st *smartState, reason string) {
	g, ok := m.smartGroupLocked(group)
	if !ok {
		return
	}
	rules := g.Smart.withDefaults()
	from := st.current
	done := make(chan struct{})
	st.done = done
	go func() {
		works := networkWorks(rules.CheckTarget)
		m.mu.Lock()
		if m.smart[group] != st || st.done != done {
			m.mu.Unlock()
			return
		}
		if !works {
			st.nextTry = time.Now().Add(retryNetwork)
			close(done)
			st.done = nil
			m.mu.Unlock()
			return
		}
		now := time.Now()
		st.held[from] = heldServer{until: now.Add(time.Duration(rules.HoldSec) * time.Second), retryAt: now.Add(retryFailed)}
		st.current = ""
		m.mu.Unlock()
		m.syncTunnels()
		m.sendSmart()
		m.pick(group, st, done, from, reason)
	}()
}

func (m *manager) startPickLocked(group string, st *smartState, from, reason string) {
	done := make(chan struct{})
	st.done = done
	go m.pick(group, st, done, from, reason)
}

type measured struct {
	id     string
	sample sample
	tunnel *Tunnel // a tunnel made just for measuring; nil for one already running
	adopt  func()
}

// measure samples these servers at once. A server already connected answers
// from its own readings: WireGuard allows one connection per key.
func (m *manager) measure(ids []string, rules Smart) map[string]measured {
	m.measureMu.Lock()
	defer m.measureMu.Unlock()
	found := map[string]measured{}
	var mu sync.Mutex
	var wg sync.WaitGroup
	for _, id := range ids {
		m.mu.Lock()
		conf, ok := m.serverLocked(id)
		live := m.tunnels[id]
		busy := m.starting[id]
		m.mu.Unlock()
		if !ok || busy {
			continue
		}
		if live != nil {
			if ping := live.PingMs(); ping > 0 && live.State() == "up" {
				found[id] = measured{id: id, sample: sample{times: []time.Duration{time.Duration(ping) * time.Millisecond}, tries: 1}}
			}
			continue
		}
		wg.Add(1)
		go func() {
			defer wg.Done()
			t, adopt, err := m.newTunnel(conf)
			if err != nil {
				logf("[%s] can't measure: %v", conf.Name, err)
				return
			}
			s := t.sample(rules.Tries, time.Duration(rules.WaitMs)*time.Millisecond)
			mu.Lock()
			found[id] = measured{id: id, sample: s, tunnel: t, adopt: adopt}
			mu.Unlock()
		}()
	}
	wg.Wait()
	m.mu.Lock()
	for id, r := range found {
		ping := -1
		if p, ok := scoreSample(r.sample, rules.WaitMs, 0, 0); ok {
			ping = max(p, 1)
		}
		m.pings[id] = pingRead{ms: ping, at: time.Now()}
	}
	m.mu.Unlock()
	return found
}

// adoptLocked makes a measuring tunnel the running one, so the pick doesn't
// have to connect a second time.
func (m *manager) adoptLocked(r measured) bool {
	conf, ok := m.serverLocked(r.id)
	if !ok || r.tunnel == nil || m.tunnels[r.id] != nil || m.starting[r.id] || confKey(conf) != confKey(r.tunnel.conf) {
		return false
	}
	delete(m.failures, r.id)
	m.tunnels[r.id] = r.tunnel
	m.confs[r.id] = confKey(conf)
	r.adopt()
	return true
}

// pick chooses a country's server and puts it to use. from and reason say what
// it is moving off and why ("" for a first connection).
func (m *manager) pick(group string, st *smartState, done chan struct{}, from, reason string) {
	m.mu.Lock()
	g, ok := m.smartGroupLocked(group)
	if !ok || m.smart[group] != st || st.done != done {
		m.mu.Unlock()
		return
	}
	rules := g.Smart.withDefaults()
	pin := st.pin
	now := time.Now()
	var eligible []string
	for _, id := range g.Members {
		h := st.held[id]
		wait := h.until
		if st.failed {
			wait = h.retryAt
		}
		if !now.Before(wait) {
			eligible = append(eligible, id)
		}
	}
	m.mu.Unlock()

	var results map[string]measured
	choice := pin
	if pin == "" {
		results = m.measure(eligible, rules)
		samples := map[string]sample{}
		for id, r := range results {
			samples[id] = r.sample
		}
		choice = bestServer(g.Members, samples, rules)
	}
	works := choice != "" || networkWorks(rules.CheckTarget)

	// The chosen server's tunnel, kept from measuring or made now.
	var chosen measured
	if r, ok := results[choice]; ok {
		chosen = r
	} else if choice != "" {
		m.mu.Lock()
		conf, known := m.serverLocked(choice)
		running := m.tunnels[choice] != nil || m.starting[choice]
		m.mu.Unlock()
		if known && !running {
			if t, adopt, err := m.newTunnel(conf); err == nil {
				chosen = measured{id: choice, tunnel: t, adopt: adopt}
			}
		}
	}

	var event *SmartEvent
	m.mu.Lock()
	stale := m.smart[group] != st || st.done != done
	adopted := false
	dropped := ""
	if !stale {
		g, ok = m.smartGroupLocked(group)
		if choice != "" && (!ok || !slices.Contains(g.Members, choice)) {
			choice = ""
		}
		switch {
		case choice != "":
			adopted = m.adoptLocked(chosen)
			prev := st.current
			if prev != "" && prev != choice {
				dropped = prev
			}
			st.current, st.failed, st.saidDown = choice, false, false
			st.nextTry = time.Time{}
			delete(st.held, choice)
			if from != "" && from != choice {
				event = &SmartEvent{Group: group, Server: choice, From: from, Event: "moved", Reason: reason}
			} else if from == "" {
				event = &SmartEvent{Group: group, Server: choice, Event: "connected"}
			}
		case st.current != "":
			// Switching to Auto found nothing better: keep the one in use.
		case !works:
			st.nextTry = time.Now().Add(retryNetwork)
		default:
			now = time.Now()
			for _, id := range eligible {
				h := st.held[id]
				if h.until.Before(now) {
					h.until = now.Add(time.Duration(rules.HoldSec) * time.Second)
				}
				h.retryAt = now.Add(retryFailed)
				st.held[id] = h
			}
			if !st.failed && len(eligible)+len(st.held) > 0 {
				event = &SmartEvent{Group: group, From: from, Event: "failed", Reason: reason}
			}
			st.failed = true
			st.nextTry = now.Add(retryFailed)
		}
		m.publishLocked()
		st.done = nil
		close(done)
	}
	m.mu.Unlock()

	for id, r := range results {
		if r.tunnel != nil && !(adopted && id == chosen.id) {
			r.tunnel.Close()
		}
	}
	if _, fromResults := results[chosen.id]; !fromResults && chosen.tunnel != nil && !adopted {
		chosen.tunnel.Close()
	}
	if stale {
		return
	}
	if dropped != "" {
		m.proxy.DropServer(dropped)
	}
	m.syncTunnels()
	if event != nil {
		logf("country %s: %s %s (%s)", group, event.Event, event.Server, event.Reason)
		m.out.send(Outgoing{Type: "smart", Event: event})
	}
	if adopted {
		status := chosen.tunnel.Status()
		m.out.send(Outgoing{Type: "tunnel", Tunnel: &status})
	}
	m.sendSmart()
	m.proxy.Recheck()
}

func (m *manager) smartStatusesLocked() []SmartStatus {
	out := []SmartStatus{}
	for id, st := range m.smart {
		out = append(out, SmartStatus{Group: id, Server: st.current, Picking: st.done != nil, Failed: st.failed})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Group < out[j].Group })
	return out
}

func (m *manager) sendSmart() {
	m.mu.Lock()
	s := m.smartStatusesLocked()
	m.mu.Unlock()
	m.out.send(Outgoing{Type: "smartStatus", Smart: s})
}

type pingRead struct {
	ms int
	at time.Time
}

// pingCountry measures a country's servers for the popup, reusing readings
// taken within the last minute.
func (m *manager) pingCountry(group string) []Ping {
	m.mu.Lock()
	g, ok := m.smartGroupLocked(group)
	if !ok {
		m.mu.Unlock()
		return []Ping{}
	}
	var due []string
	for _, id := range g.Members {
		_, live := m.tunnels[id]
		if r, ok := m.pings[id]; live || !ok || time.Since(r.at) > measureFresh {
			due = append(due, id)
		}
	}
	m.mu.Unlock()
	for _, r := range m.measure(due, g.Smart.withDefaults()) {
		if r.tunnel != nil {
			r.tunnel.Close()
		}
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	out := []Ping{}
	for _, id := range g.Members {
		if t := m.tunnels[id]; t != nil {
			ping := t.PingMs()
			if t.State() == "down" {
				ping = -1
			}
			out = append(out, Ping{Server: id, PingMs: ping})
		} else if r, ok := m.pings[id]; ok {
			out = append(out, Ping{Server: id, PingMs: r.ms})
		}
	}
	return out
}
