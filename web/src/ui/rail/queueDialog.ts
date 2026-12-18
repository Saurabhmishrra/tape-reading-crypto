import { VENUES } from '../../config';
import { queueStats, type PriceQueue } from '../../engine/queue';
import { fmtUsd } from '../../util/format';

export function showQueues(coin: string, side: 'bid' | 'ask', t: number, rows: PriceQueue[], demo = false) {
  const dialog = document.createElement('dialog');
  dialog.className = 'queue-dialog';
  dialog.setAttribute('aria-labelledby', 'queue-heading');
  dialog.innerHTML = `<form method="dialog"><button aria-label="Close queue">Close ×</button></form>
    <h2 id="queue-heading"></h2><p></p><select aria-label="Venue and exact price"></select>
    <div class="queue-stats"></div><table><thead><tr><th>Position</th><th>Size group</th><th>Size</th><th>USD ahead</th></tr></thead><tbody></tbody></table>
    <small>Sizes and sequence are inferred from book changes. One entry can represent several orders. Size groups are relative to this price. Exchange priority is unknown.</small>`;
  dialog.querySelector('h2')!.textContent = coin + ' · ' + side + ' queue';
  dialog.querySelector('p')!.textContent = (demo ? 'Simulated' : 'Estimated') + ' snapshot · ' + new Date(t).toISOString().slice(11, 19) + ' UTC';
  const select = dialog.querySelector('select')!, table = dialog.querySelector('table')!, stats = dialog.querySelector('.queue-stats')!;
  for (const row of rows) {
    const venue = VENUES.find(v => v.id === row.venue)?.label ?? 'Simulated venue';
    select.add(new Option(venue + ' · $' + String(row.price) + ' · ' + row.usd.length + ' entries'));
  }
  function render() {
    const usd = rows[select.selectedIndex]?.usd ?? [], s = queueStats(usd);
    table.hidden = select.hidden = !s;
    if (!s) { stats.textContent = 'This price is no longer visible in a live book.'; return; }
    stats.textContent = [usd.length + ' entries', 'Total ' + fmtUsd(s.total), 'Mean ' + fmtUsd(s.mean),
      'Median ' + fmtUsd(s.median), 'Largest ' + fmtUsd(s.max)].join('  ·  ');
    const body = table.tBodies[0]!;
    body.replaceChildren();
    let ahead = 0;
    usd.forEach((v, i) => {
      const row = body.insertRow();
      for (const value of [String(i + 1), s.groups[i]!, fmtUsd(v), fmtUsd(ahead)]) row.insertCell().textContent = value;
      row.dataset.group = s.groups[i];
      ahead += v;
    });
  }
  select.onchange = render;
  render();
  dialog.onclose = () => dialog.remove();
  document.body.append(dialog);
  dialog.showModal();
}
