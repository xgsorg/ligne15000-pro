'use strict';
const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g,
  (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtDate = (t) => t ? new Date(t).toLocaleString('fr-CA') : '';
function table(title, rows) {
  if (!rows.length) return '<h2>' + esc(title) + '</h2><p>Aucun.</p>';
  return '<h2>' + esc(title) + ' (' + rows.length + ')</h2><table><tr><th>Date</th><th>Référence</th><th>Client</th><th>Items</th><th>Total</th><th>Statut</th><th>Expire</th></tr>' +
    rows.map((p) => '<tr><td>' + esc(fmtDate(p.created_at)) + '</td><td>' + esc(p.reference) +
      '</td><td>' + esc(p.name) + '<br>' + esc(p.email) + '</td><td>' + esc(p.items) +
      '</td><td>' + esc(p.total.toFixed(2) + ' ' + p.currency) + '</td><td>' + esc(p.status) +
      '</td><td>' + esc(fmtDate(p.expires_at)) + '</td></tr>').join('') + '</table>';
}
async function load() {
  const out = document.getElementById('out');
  out.textContent = 'Chargement…';
  try {
    const r = await fetch('/api/admin/stats', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: document.getElementById('pw').value }),
    });
    const d = await r.json();
    if (!r.ok) { out.textContent = d.error || 'Accès refusé'; return; }
    out.innerHTML = '<div class="cards">' +
      '<div class="card"><strong>' + esc(d.visits) + '</strong><br>visites</div>' +
      '<div class="card"><strong>' + esc(d.payments_count) + '</strong><br>paiements/commandes</div>' +
      '<div class="card"><strong>' + esc(d.subscriptions_count) + '</strong><br>abonnements</div>' +
      '<div class="card"><strong>' + esc((d.paid_total_cents / 100).toFixed(2)) + ' $</strong><br>payé/libéré/activé</div>' +
      '<div class="card">Base : <strong>' + esc(d.db) + '</strong>' + (d.persistent ? ' (permanente)' : ' (non permanente)') + '</div></div>' +
      '<h2>IP dernières 24h ('+esc(d.ips_count_24h||0)+')</h2>'+((d.ips_24h||[]).length?'<table><tr><th>Date</th><th>IP</th><th>Page</th></tr>'+d.ips_24h.map(x=>'<tr><td>'+esc(fmtDate(x.created_at))+'</td><td>'+esc(x.ip)+'</td><td>'+esc(x.path)+'</td></tr>').join('')+'</table>':'<p>Aucune.</p>')+table('Abonnements', d.subscriptions || []) + table('Paiements / commandes', d.payments || []);
  } catch (e) { out.textContent = 'Erreur réseau'; }
}
document.getElementById('go').addEventListener('click', load);
document.getElementById('pw').addEventListener('keydown', (e) => { if (e.key === 'Enter') load(); });
