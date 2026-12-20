// Small facts about a server's host machine that several modules show: listening ports, firewall, LAN address.

// Listening TCP sockets: { port: ['127.0.0.1', '*', ...] }
export async function listening(host) {
  const out = await host.sh('ss -ltnH 2>/dev/null || netstat -ltn 2>/dev/null').catch(() => '');
  const map = {};
  for (const line of out.split('\n')) {
    const m = line.match(/\s((?:\[[^\]]*\]|[^\s:]+|\*)):(\d+)\s/);
    if (!m) continue;
    const addr = m[1].replace(/^\[|\]$/g, '').replace(/%.*/, '');
    if (!(map[m[2]] ||= []).includes(addr)) map[m[2]].push(addr);
  }
  return map;
}

// Which firewall services are active (no root needed, so we can't read their rules).
export async function firewall(host) {
  const out = await host.sh('for u in ufw firewalld nftables iptables; do printf "%s=%s\\n" "$u" "$(systemctl is-active "$u" 2>/dev/null)"; done').catch(() => '');
  const active = out.split('\n').filter((l) => l.endsWith('=active')).map((l) => l.split('=')[0]);
  return { checked: !!out, active };
}

// The host's main LAN IPv4 address: the default route's interface, skipping VPN/virtual interfaces (a VPN's
// default route would otherwise give its tunnel address, which nobody at home can reach).
const VIRTUAL = /^(lo|wg|tun|tap|tailscale|zt|docker|br-|veth|virbr|vmnet|vboxnet|cni|flannel|kube)/;
export async function lanAddress(host) {
  const out = await host.sh('ip -4 route show default 2>/dev/null; echo ---; ip -4 -o addr show scope global 2>/dev/null; true').catch(() => '');
  const [routes = '', addrs = ''] = out.split('---');
  const byIf = new Map();
  for (const l of addrs.split('\n')) { const m = l.match(/^\d+:\s+(\S+)\s+inet\s+([\d.]+)\//); if (m && !byIf.has(m[1])) byIf.set(m[1], m[2]); }
  for (const l of routes.split('\n')) {
    const dev = l.match(/\bdev (\S+)/)?.[1]; if (!dev || VIRTUAL.test(dev)) continue;
    const src = l.match(/\bsrc ([\d.]+)/)?.[1] || byIf.get(dev);
    if (src) return src;
  }
  for (const [dev, ip] of byIf) if (!VIRTUAL.test(dev)) return ip;
  return null;
}

// Is this bind address reachable from other machines?
export const isLoopback = (a) => /^(::ffff:)?(127\.|::1$|localhost$)/.test(a || '');
export const isWildcard = (a) => ['*', '0.0.0.0', '::', '::ffff:0.0.0.0', ''].includes(a ?? '');
