import '@fontsource/space-grotesk/400.css';
import '@fontsource/space-grotesk/500.css';
import '@fontsource/space-grotesk/700.css';
import '@fontsource/jetbrains-mono/400.css';
import '@fontsource/jetbrains-mono/500.css';
import './ui/styles.css';
import { mountDrawer } from './ui/drawer';
import { mountFooter } from './ui/footer';
import { mountTopbar } from './ui/topbar';
import { fmtIst } from './util/format';

const app = document.getElementById('app')!;
const top = mountTopbar(() => { /* coin wiring arrives with the data tasks */ });
const drawer = mountDrawer();

const main = document.createElement('main');
main.className = 'stage';
main.innerHTML = `
  <section class="map" aria-label="Liquidity map">
    <div class="map-empty">
      <div class="ramp" aria-hidden="true"></div>
      <p class="map-title">The map starts when the page opens.</p>
      <p class="map-sub">Order-book depth and levels draw here, each one graded against random levels.</p>
    </div>
  </section>
  <aside class="ladder" aria-label="Level ladder">
    <h2 class="ladder-title">Levels</h2>
    <p class="placeholder">Nearest levels above and below price, with their grade, list here.</p>
  </aside>`;

app.append(top.el, main, drawer.el, mountFooter());

const tick = () => top.setClock(fmtIst(Date.now()));
tick();
setInterval(tick, 15_000);
