// alerts.js: what to tell you when a server you use dies or comes back.

/**
 * The member a group would use now, leaving out one server: the first that's
 * up, or for a fastest group the quickest that's up.
 */
export function nextMember(group, tunnels, without) {
  const up = group.members.filter((id) => id !== without && tunnels[id]?.state === "up");
  if (!group.fastest || up.length < 2) return up[0] ?? "";
  const speed = (id) => tunnels[id]?.pingMs || Infinity;
  return up.reduce((a, b) => (speed(b) < speed(a) ? b : a));
}

/**
 * The alert for one server's state change, or null for none.
 * @param prev    the server's state before ("up", "down", ...)
 * @param next    its new state
 * @param ctx     {server, groups (in-use groups it's in), tunnels, names: id -> name, killSwitch}
 * @returns {{title, message}} | null
 */
export function alertFor(prev, next, ctx) {
  const { server, groups = [], tunnels = {}, names = {}, killSwitch = true } = ctx;
  if (prev === "up" && next === "down") {
    const g = groups[0];
    if (g) {
      const other = nextMember(g, tunnels, server.id);
      if (other) {
        return {
          title: `${g.name}: switched to ${names[other] ?? "another server"}`,
          message: `${server.name} stopped answering. Sites on ${g.name} now go through ${names[other] ?? "another server"}.`,
        };
      }
      return {
        title: `${g.name}: every server is down`,
        message: `${server.name} stopped answering and no other server in ${g.name} is up. ${killSwitch ? "Its sites are blocked until one comes back." : "Its sites use your normal connection until one comes back."}`,
      };
    }
    return {
      title: `${server.name} is down`,
      message: `It stopped answering. ${killSwitch ? "Sites using it are blocked until it's back." : "Sites using it go out your normal connection until it's back."}`,
    };
  }
  if (prev === "down" && next === "up") {
    return { title: `${server.name} is back`, message: "It's answering again. Sites using it work as before." };
  }
  return null;
}

/**
 * The alert for something the helper did with an SLVPN country, or null.
 * @param e    {event, server, from, reason}
 * @param ctx  {country, name: id -> server name, wasDown, killSwitch}
 */
export function countryAlert(e, { country, name, wasDown = false, killSwitch = true }) {
  if (e.event === "moved") {
    // Your own pick needs no telling, unless the country had stopped working.
    if (e.reason === "picked_by_person") return null;
    return { title: `${country}: switched to ${name(e.server)}`, message: `${name(e.from)} stopped working. Sites on ${country} now go through ${name(e.server)}.` };
  }
  if (e.event === "failed") {
    const what = e.server ? `${name(e.server)} stopped answering.` : "None of its servers are answering.";
    return {
      title: e.server ? `${country}: ${name(e.server)} is down` : `${country}: no server is working`,
      message: `${what} ${killSwitch ? "Its sites are blocked until it's back." : "Its sites use your normal connection until it's back."}`,
    };
  }
  if (e.event === "connected" && wasDown) {
    return { title: `${country} is back`, message: `Sites on it now go through ${name(e.server)}.` };
  }
  return null;
}
