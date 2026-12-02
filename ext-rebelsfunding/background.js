// Orchestrator for a full RebelsFunding account scan. Ported from
// bbb-trading/trading-back/platforms/rebelsfunding.py (a proven Playwright
// scraper for this exact site) -- selectors, flow, and field logic mirror
// that file closely. Runs the whole scan in a dedicated wide browser window
// (RF-Trader hides its Positions tab bar below ~2400px viewport width) so it
// doesn't hijack whatever window the user is actually working in.
//
// Unlike tastyfx's content-script-watches-an-open-tab model, this drives
// navigation itself via chrome.tabs + chrome.scripting.executeScript, since
// the data lives across two different origins (RF Client Zone for
// Balance/account list, RF-Trader for live positions/Equity) and multiple
// accounts that have to be visited one at a time.

const REBELSFUNDING_URL = 'https://rf-zone.rebelsfunding.com/';
// Shared with the tastyfx extension -- see ext-server/server.js.
const SERVER_URL = 'https://moreleadnow.com/api/ext';
// Basic Auth credentials live in auth.js, which is gitignored. Copy
// auth.example.js to auth.js and fill in the user:password that matches
// the basic_auth hash in deploy/Caddyfile.
importScripts('auth.js');
const SERVER_AUTH = 'Basic ' + btoa(self.SERVER_CREDENTIALS);
// config.json's runtime mirror (see trading-console/src/lib/useConfigView.js
// and ext-server's CONFIG_MIRROR_FILE) -- public, no Authorization header,
// same file RuleEditForm's rules and SettingsPage's "Trade Min PL %" field
// both read/write. Read here (not SERVER_URL's /api/ext) since that's the
// one place this value is actually mirrored to the browser/extension.
const CONFIG_MIRROR_URL = 'https://moreleadnow.com/data/config.json';
const SCAN_WINDOW = { width: 2400, height: 1200 };
const TAB_LOAD_TIMEOUT_MS = 20000;
const RF_TRADER_TAB_TIMEOUT_MS = 10000;
// Fallback used whenever config.json is unreachable, missing the key, or
// holds something non-numeric -- keeps a scan from silently counting EVERY
// closed trade (tradeMinPlPct=0 would do that) just because the mirror had
// a hiccup. Matches SettingsPage's own default so a first-run account with
// nothing saved yet behaves the same on both sides.
const DEFAULT_TRADE_MIN_PL_PCT = 0.5;

// Fetched once per scan (not per account -- see its call site in the scan
// loop below), not injected into any page: this is a plain cross-origin
// fetch from the extension's own service worker, which manifest.json's
// host_permissions for moreleadnow.com already allows without a page
// context. Falls back to DEFAULT_TRADE_MIN_PL_PCT on any failure (network
// error, missing key, non-numeric value) rather than letting a config.json
// hiccup block or skew an entire scan.
async function fnFetchTradeMinPlPct() {
  try {
    // The whole moreleadnow.com domain sits behind Caddy Basic Auth (see
    // deploy/Caddyfile), /data/ included -- without the header this got a
    // 401 and quietly fell back to DEFAULT_TRADE_MIN_PL_PCT every scan.
    const res = await fetch(CONFIG_MIRROR_URL, { cache: 'no-store', headers: { Authorization: SERVER_AUTH } });
    if (!res.ok) return DEFAULT_TRADE_MIN_PL_PCT;
    const json = await res.json();
    const n = Number(json?.['trade-min-pl-pct']);
    return Number.isFinite(n) && n > 0 ? n : DEFAULT_TRADE_MIN_PL_PCT;
  } catch {
    return DEFAULT_TRADE_MIN_PL_PCT;
  }
}

// RF Client Zone's Open trades list has no current price, but the
// dashboard's stop-loss risk ($) needs one (Latest, see stopLossRiskAmount
// in trading-console/src/lib/compute.js). Use market-server's own FX rates
// (market.csv: Symbol,Rate,FetchedAt, refreshed on its configured
// interval). Fetched once per scan; {} on any failure, which just leaves
// Latest blank for that scan.
const MARKET_RATES_URL = 'https://moreleadnow.com/data/market.csv';
async function fnFetchMarketRates() {
  try {
    const res = await fetch(MARKET_RATES_URL, { cache: 'no-store', headers: { Authorization: SERVER_AUTH } });
    if (!res.ok) return {};
    const rates = {};
    for (const line of (await res.text()).split('\n').slice(1)) {
      const [symbol, rate] = line.split(',');
      if (symbol && Number.isFinite(parseFloat(rate))) rates[symbol.trim()] = rate.trim();
    }
    return rates;
  } catch {
    return {};
  }
}

// Read positions and account figures from RF Client Zone's own account
// page instead of opening RF-Trader for every account (Tuan, 2026-11-27).
// The RF-Trader path is kept behind this flag in case the account page
// ever stops showing something the dashboard needs.
const USE_RF_TRADER = false;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function waitForTabComplete(tabId, timeoutMs = TAB_LOAD_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    function check() {
      chrome.tabs.get(tabId, (tab) => {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
          return;
        }
        if (tab.status === 'complete') {
          resolve(tab);
          return;
        }
        if (Date.now() - start > timeoutMs) {
          reject(new Error(`Timed out waiting for tab ${tabId} to finish loading`));
          return;
        }
        setTimeout(check, 300);
      });
    }
    check();
  });
}

// Polls the tab's visible text for `text` appearing, rather than a fixed
// sleep -- SPA route transitions (e.g. clicking "Details") don't fire a real
// page-load event, so waitForTabComplete alone can't tell when the new
// content has actually rendered. Mirrors the Python scraper's
// page.wait_for_selector("text=...") calls.
async function waitForTextInTab(tabId, text, timeoutMs = 10000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const found = await execInTab(tabId, (t) => document.body.innerText.includes(t), [text]).catch(() => false);
    if (found) return true;
    await sleep(400);
  }
  return false;
}

// Polls a tab's own URL (not its text content) until `predicate` matches or
// the timeout elapses. Used specifically to wait out RF-Trader's SSO
// token-exchange redirect: the tab first lands on
// "pcwebtrader.rf-trader.com/sign-in?Token=..." and only client-side JS
// later navigates it to the real terminal URL, so `waitForTabComplete`
// (which fires on the sign-in page's own load, not the later redirect)
// isn't enough on its own.
function waitForTabUrlChange(tabId, predicate, timeoutMs) {
  return new Promise((resolve) => {
    const start = Date.now();
    function check() {
      chrome.tabs.get(tabId, (tab) => {
        if (chrome.runtime.lastError) {
          resolve(null);
          return;
        }
        if (predicate(tab.url || '')) {
          resolve(tab);
          return;
        }
        if (Date.now() - start > timeoutMs) {
          resolve(tab);
          return;
        }
        setTimeout(check, 400);
      });
    }
    check();
  });
}

function waitForNewTab(openerTabId, timeoutMs = RF_TRADER_TAB_TIMEOUT_MS) {
  return new Promise((resolve) => {
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      chrome.tabs.onCreated.removeListener(listener);
      resolve(null);
    }, timeoutMs);

    function listener(tab) {
      if (done || tab.openerTabId !== openerTabId) return;
      done = true;
      clearTimeout(timer);
      chrome.tabs.onCreated.removeListener(listener);
      resolve(tab);
    }
    chrome.tabs.onCreated.addListener(listener);
  });
}

async function execInTab(tabId, func, args = []) {
  const results = await chrome.scripting.executeScript({ target: { tabId }, func, args });
  return results[0]?.result;
}

async function execInAllFrames(tabId, func, args = []) {
  return chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func, args });
}

async function execInFrame(tabId, frameId, func, args = []) {
  const results = await chrome.scripting.executeScript({ target: { tabId, frameIds: [frameId] }, func, args });
  return results[0]?.result;
}

// ---- Injected page functions (must be fully self-contained: no closures
// over background.js variables, only their own `args`). ----

function fnIsLoggedIn() {
  const els = document.querySelectorAll('button, [role="button"], a');
  for (const el of els) {
    if (el.textContent.trim() === 'Details') return true;
  }
  return false;
}

// NOTE: this function is injected into the page via
// chrome.scripting.executeScript, which only serializes the function's OWN
// body -- it can't reference other top-level functions in this file (they
// don't exist in the injected context). simulateClick is therefore defined
// INSIDE, not shared at module scope, even though that duplicates it
// relative to AlphaCapital's copy. (A prior version called an outer
// simulateClick and regressed BOTH tabs to "tab-click-failed" -- the
// ReferenceError it threw is invisible through this API, see
// fnEnsurePanelAndGetBbox's equivalent note in ext-alphacapital/background.js.)
async function fnClickTab(tabName) {
  // Dispatches real mouse events instead of calling el.click() -- confirmed
  // in a sibling extension (AlphaCapital) that native .click() can silently
  // do nothing on elements whose framework listens for real pointer/mouse
  // events rather than the DOM .click() method. Retrying the tab switch
  // with escalating waits made no difference at all here, which timing
  // alone can't explain -- pointing at the click itself never having
  // worked, not a rendering delay.
  function simulateClick(el) {
    const rect = el.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
      const Ctor = type.startsWith('pointer') ? PointerEvent : MouseEvent;
      el.dispatchEvent(new Ctor(type, { bubbles: true, cancelable: true, clientX: x, clientY: y }));
    }
  }
  // Chakra UI tabs (confirmed live: class "chakra-tabs__tab") track the
  // active tab via aria-selected -- reading this after the click tells us
  // definitively whether the click actually changed which tab is selected
  // (a real switch that just needs more time/a different tabIndex
  // afterward) versus never registering with the app's click handler at
  // all (same class of problem as the ReferenceError-caused regression
  // this function already hit once).
  function tabStates() {
    return Array.from(document.querySelectorAll('[role="tab"]')).map((t) => ({
      text: t.textContent.trim(),
      selected: t.getAttribute('aria-selected'),
    }));
  }
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  const before = tabStates();
  // RF Client Zone redesign (confirmed live 2026-11-27): the Challenge/
  // Funded/Free trial switcher is no longer Chakra role="tab" elements but
  // a segmented control -- <div class="kx-seg" role="group"
  // aria-label="Account type"> holding <button aria-pressed>Challenge<span
  // class="kx-seg-count">7</span></button>. The count span makes the
  // button's textContent "Challenge7", so neither the exact role-tab match
  // nor the leaf-text match below can find it; strip the count instead.
  function segStates() {
    return Array.from(document.querySelectorAll('.kx-seg button[aria-pressed]')).map((b) => ({
      text: b.textContent.trim(),
      pressed: b.getAttribute('aria-pressed'),
    }));
  }
  for (const b of document.querySelectorAll('.kx-seg button')) {
    const count = b.querySelector('.kx-seg-count');
    const label = (count ? b.textContent.replace(count.textContent, '') : b.textContent).trim();
    if (label === tabName) {
      simulateClick(b);
      await sleep(600);
      return { clicked: true, via: 'kx-seg', pressed: b.getAttribute('aria-pressed'), after: segStates() };
    }
  }
  const roleTabs = document.querySelectorAll('[role="tab"]');
  for (const t of roleTabs) {
    if (t.textContent.trim() === tabName) {
      simulateClick(t);
      await sleep(600);
      return { clicked: true, via: 'role-tab', tag: t.tagName, cls: t.className || '', before, after: tabStates() };
    }
  }
  const all = document.querySelectorAll('body *');
  for (const el of all) {
    if (el.children.length === 0 && el.textContent.trim() === tabName) {
      simulateClick(el);
      await sleep(600);
      return {
        clicked: true,
        via: 'leaf-text',
        tag: el.tagName,
        cls: el.className || '',
        parentTag: el.parentElement?.tagName,
        parentCls: el.parentElement?.className || '',
        before,
        after: tabStates(),
      };
    }
  }
  return { clicked: false, before };
}

function fnParseAccounts(tabLabel) {
  // Confirmed live (2026-08-15) that an account's status can be "Failed" (a
  // challenge that breached its limits), not just Active/Inactive -- the
  // account still has a real, visible "Details" button same as any other,
  // so excluding it here desyncs tabIndex from fnClickDetailsAt's own count
  // (which is status-agnostic, just every visible Details button). Every
  // account listed AFTER a skipped one then gets clicked one index early,
  // landing on the wrong account with no error -- the exact mechanism
  // behind a real run's account-id-mismatch on three accounts in one scan.
  // Declared inside the function, not at module scope -- this is an
  // injected page function (see the comment above fnIsLoggedIn), so it
  // only has access to its own local scope once serialized into the page.
  const ACCOUNT_STATUS_VALUES = ['Active', 'Inactive', 'Failed', 'Passed', 'Breached', 'Closed', 'Pending'];

  // RF Client Zone redesign (confirmed live 2026-11-27): each account is a
  // <div class="kx-acc-row"> with labelled cells -- account id in
  // .kx-acc-main .kx-cell-main, program in .kx-acc-main .kx-cell-sub
  // (followed by an inline " · Phase 1/2" span), balance in
  // .kx-acc-balance .kx-cell-main, phase in .kx-acc-extra, status in
  // .kx-acc-status. The phase-badge is now a separate .kx-acc-chain button
  // and the status comes AFTER balance/phase, so the old line-anchored
  // parser below no longer lines up. Read the cells directly, only for
  // rows whose Details button is visible -- same filter fnClickDetailsAt
  // uses, so tabIndex stays in step with its button count.
  const rows = Array.from(document.querySelectorAll('.kx-acc-row'));
  if (rows.length) {
    const accounts = [];
    let tabIndex = 0;
    for (const row of rows) {
      const details = Array.from(row.querySelectorAll('button, [role="button"]')).find(
        (b) => b.textContent.trim() === 'Details' && b.offsetParent !== null
      );
      if (!details) continue;
      const cell = (sel) => row.querySelector(sel)?.textContent.trim() || '';
      const sub = row.querySelector('.kx-acc-main .kx-cell-sub');
      const inline = sub?.querySelector('.kx-acc-inline');
      const program = sub ? (inline ? sub.textContent.replace(inline.textContent, '') : sub.textContent).trim() : '';
      accounts.push({
        account: cell('.kx-acc-main .kx-cell-main'),
        status: cell('.kx-acc-status'),
        program,
        balance: cell('.kx-acc-balance .kx-cell-main'),
        // See the old parser's note below: Funded accounts have no real phase.
        phase: tabLabel === 'Funded' ? 'Fund' : cell('.kx-acc-extra'),
        tab: tabLabel,
        tabIndex,
      });
      tabIndex += 1;
    }
    return accounts;
  }

  // Pre-redesign layout (Chakra tabs + <article> cards), kept as a fallback.
  function findContainerWithText(marker) {
    const articles = document.querySelectorAll('article');
    for (const el of articles) {
      if (el.textContent.includes(marker)) return el;
    }
    return null;
  }
  const container = findContainerWithText('Details') || document.body;
  const text = container.innerText || container.textContent || '';
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);

  // Confirmed live (2026-09-07) that RF Client Zone renders a small
  // phase-progress badge (a bare "1"/"2"/etc, matching the same phase
  // number the real Phase column shows a few lines later, e.g. badge "2"
  // alongside Phase "2/2") right next to an account's name for any
  // account past phase 1 -- and that this extra line breaks a fixed
  // 5-line-per-account stride: a badge account either went missing
  // entirely, or was mis-recorded with the badge digit AS the account id
  // ("2" instead of "RF-880-46585") and every field after it shifted.
  // Anchor on the Status line instead -- one of a small closed set of
  // known values, so it's a reliable anchor regardless of exactly how
  // many extra lines a given account's card renders -- and walk back
  // from there for the real account name, skipping over a bare 1-2-digit
  // line (the badge; a real account id is always either "RF-xxx-xxxxx"
  // or an 11-14 digit string, never a bare 1-2-digit number).
  const BADGE_RE = /^\d{1,2}$/;

  const accounts = [];
  let tabIndex = 0;
  for (let j = 0; j < lines.length; j++) {
    if (!ACCOUNT_STATUS_VALUES.includes(lines[j])) continue;
    if (j + 3 >= lines.length) continue;
    let nameIdx = j - 1;
    if (nameIdx < 0 || lines[nameIdx] === 'Details') continue;
    if (BADGE_RE.test(lines[nameIdx]) && nameIdx - 1 >= 0 && lines[nameIdx - 1] !== 'Details') {
      nameIdx -= 1;
    }
    accounts.push({
      account: lines[nameIdx],
      status: lines[j],
      program: lines[j + 1],
      balance: lines[j + 2],
      // On the Funded tab this line isn't a real "phase 1/2" the way
      // Challenge cards have -- a funded account has already cleared every
      // phase, so it's not something worth reading off the page at all.
      // Report it as the fixed label "Fund" instead of whatever text
      // happens to sit there.
      phase: tabLabel === 'Funded' ? 'Fund' : lines[j + 3],
      tab: tabLabel,
      tabIndex,
    });
    tabIndex += 1;
  }
  return accounts;
}

function fnClickDetailsAt(index) {
  // Chakra keeps every tab's TabPanel mounted in the DOM simultaneously
  // (hidden via CSS, not unmounted) -- confirmed live via aria-selected
  // correctly flipping to "Funded" on click, yet still landing on
  // Challenge's first account. Without a visibility filter, this indexes
  // across ALL tabs' Details buttons at once, not just the active tab's --
  // Challenge's buttons sort first in DOM order, so index 0 for ANY other
  // tab always resolved to Challenge's index 0 instead. fnParseAccounts
  // (discovery) didn't have this bug because .innerText, unlike
  // .textContent, already excludes hidden elements' text.
  const buttons = Array.from(document.querySelectorAll('button, [role="button"]')).filter(
    (b) => b.textContent.trim() === 'Details' && b.offsetParent !== null
  );
  if (index < buttons.length) {
    buttons[index].click();
    return true;
  }
  return false;
}


// Also checks whether `expectedAccountId` actually appears on this page --
// confirmed via a real run that a failed tab-switch (dashboard resets to
// its default tab on every fresh navigation, and "Details" buttons are
// indexed per-tab) can silently land on a DIFFERENT account's Details page
// at the same tabIndex, which then gets attributed to the wrong AccountID
// in the CSV with no error at all. This makes that mismatch detectable
// instead of silently trusting whatever balance/equity is on screen.
function fnScrapeBalanceEquity(expectedAccountId) {
  function findContainerWithText(marker) {
    const articles = document.querySelectorAll('article');
    for (const el of articles) {
      if (el.textContent.includes(marker)) return el;
    }
    return null;
  }
  const container = findContainerWithText('Balance') || document.body;
  const text = container.innerText || container.textContent || '';
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  function valueAfter(label) {
    const idx = lines.indexOf(label);
    return idx >= 0 && idx + 1 < lines.length ? lines[idx + 1] : '';
  }
  const bodyText = document.body.innerText || document.body.textContent || '';
  const accountIdFound = expectedAccountId ? bodyText.includes(expectedAccountId) : null;
  return {
    balance: valueAfter('Balance'),
    equity: valueAfter('Equity'),
    accountIdFound,
    // Debug aid for account-id-mismatch: the existing "re-parse fresh right
    // before clicking" fix still leaves a real mismatch rate (multiple
    // accounts in one run, all exhausting every retry), so this is here to
    // find out WHICH account actually got landed on instead of the
    // requested one -- a first-line snapshot of whatever card is showing.
    mismatchContext: accountIdFound === false ? lines.slice(0, 12) : null,
  };
}

// Reads the account Details page's "Trading information" and "Challenge
// rules" / "Account rules" cards (confirmed live 2026-11-27):
//   Used margin $4,813.59 / Unrealized P/L +$338.44
//   "of 8% profit target" (Funded: "No profit target on this account.")
//   Daily drawdown "0% / 5%", Absolute drawdown "0% / 10%"
//   Initial balance $40,000.00, Today's starting equity $39,819.63
// Raw strings only -- scrapeAccount turns them into the CSV fields.
function fnScrapeAccountRules() {
  const lines = (document.body.innerText || '').split('\n').map((l) => l.trim()).filter(Boolean);
  function valueAfter(label) {
    const idx = lines.indexOf(label);
    return idx >= 0 && idx + 1 < lines.length ? lines[idx + 1] : '';
  }
  function limitPct(label) {
    const m = valueAfter(label).match(/\/\s*([\d.]+)%/);
    return m ? m[1] : '';
  }
  const target = lines.map((l) => l.match(/^of ([\d.]+)% profit target$/)).find(Boolean);
  return {
    usedMargin: valueAfter('Used margin'),
    unrealizedPL: valueAfter('Unrealized P/L'),
    initialBalance: valueAfter('Initial balance'),
    todayStartingEquity: valueAfter("Today's starting equity"),
    dailyDrawdownLimitPct: limitPct('Daily drawdown'),
    absoluteDrawdownLimitPct: limitPct('Absolute drawdown'),
    profitTargetPct: target ? target[1] : '',
  };
}

// RF Client Zone shows this exact empty state -- no trade table, no Trade
// list (Closed/Open/Pending) toggle at all -- until the account's FIRST
// trade closes, regardless of whether it currently has an open position.
// Confirmed live 2026-12-02 on RCF-842-57529, a funded account with a real
// open position (Used margin/Unrealized P/L both non-zero on its Details
// page) but zero closed trades: its Statistics page read "No trades
// found. Statistics appear after the first closed trade." instead of any
// table or segmented control. Checked up front (see scrapeAccount's call
// site) so this normal, expected platform state doesn't burn
// fnScrapeClosedTradesPagePlPercents'/fnScrapeOpenTrades' full retry
// budgets against elements that will never appear, and isn't logged as a
// scrape diagnostic (closed-trades-table-not-found / open-trades-not-read)
// that looks like a bug when it isn't one.
function fnCheckNoTradesYet() {
  return /No trades found/i.test(document.body.innerText || '');
}

// On the Statistics page: switches the "Trade list" segmented control to
// Open and reads that table (Symbol, Order number, Direction, Open price,
// Stop loss, Take profit, Volume, Opened). Prices come rounded to 4
// decimals -- the site's own /api/history returns them that way too.
// The Symbol cell also holds a mobile-only sub-line ("3.30 lots · date"),
// so only its first text node is the symbol.
async function fnScrapeOpenTrades() {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const openBtn = Array.from(document.querySelectorAll('[aria-label="Trade list"] button')).find(
    (b) => b.textContent.trim() === 'Open'
  );
  if (!openBtn) return { found: false, reason: 'open-button-not-found' };
  if (openBtn.getAttribute('aria-pressed') !== 'true') openBtn.click();
  for (let i = 0; i < 15; i++) {
    await sleep(200);
    if (openBtn.getAttribute('aria-pressed') !== 'true') continue;
    const table = Array.from(document.querySelectorAll('table')).find((t) => {
      const h = Array.from(t.querySelectorAll('thead th')).map((th) => th.textContent.trim());
      return h.includes('Order number') && h.includes('Open price') && !h.includes('Close price');
    });
    if (!table) continue;
    const headers = Array.from(table.querySelectorAll('thead th')).map((th) => th.textContent.trim());
    const col = (name) => headers.indexOf(name);
    const trades = [];
    for (const tr of table.querySelectorAll('tbody tr')) {
      const cells = tr.querySelectorAll('td');
      const text = (name) => (cells[col(name)] ? cells[col(name)].textContent.trim() : '');
      const orderNumber = text('Order number');
      if (!/^\d+$/.test(orderNumber)) continue; // "no records" placeholder row
      const symCell = cells[col('Symbol')];
      trades.push({
        orderNumber,
        symbol: symCell ? symCell.childNodes[0].textContent.trim() : '',
        direction: text('Direction'),
        openPrice: text('Open price'),
        stopLoss: text('Stop loss'),
        takeProfit: text('Take profit'),
        volume: text('Volume'),
      });
    }
    return { found: true, trades };
  }
  return { found: false, reason: 'open-table-not-found' };
}

// Total Trades used to be read off RF Client Zone's "Show Detailed
// Statistics" accordion (Consistency Score > Basic Metrics). Dropped per
// Tuan (2026-09-14): that card is gated behind a minimum-trades threshold
// ("Make N more trades to unlock your consistency score", confirmed live
// on RF-412-47507) and simply never renders for low-activity accounts.
//
// Replaced with the "Statistics" card that sits on this SAME RF Client
// Zone account Details page (right below Balance/Equity/Free
// Margin/Used Margin, above "Basic challenge statistics") -- confirmed
// live via screenshot: a card labeled "Statistics" / "View detailed
// charts, trade history and performance metrics" with an arrow, which
// routes (in-app, same tab) to a "Charts" page carrying Profit Factor,
// Positions Count, Win/Loss trades etc.
//
// This click is now PURELY a navigation step, not a data source in its
// own right -- Positions Count itself was replaced as of 2026-09-18 (see
// the "Total Trades used to be 'Positions Count'..." comment a little
// further down, and scrapeAccount's own call site) by counting Closed
// Trades rows whose |P/L %| exceeds the Trade Min PL % threshold. Clicking
// "Statistics" is still required only because it's the one route onto
// that Charts page in the first place, where the Closed Trades tab lives.
// This is still RF Client Zone (scanTabId), not RF-Trader -- no login/new
// tab needed.
function fnClickStatisticsCard() {
  function simulateClick(el) {
    const rect = el.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
      const Ctor = type.startsWith('pointer') ? PointerEvent : MouseEvent;
      el.dispatchEvent(new Ctor(type, { bubbles: true, cancelable: true, clientX: x, clientY: y }));
    }
  }
  const TARGET = 'Statistics';
  const all = document.querySelectorAll('body *');
  for (const el of all) {
    if (el.children.length === 0 && el.textContent.trim() === TARGET) {
      simulateClick(el);
      return { clicked: true, via: 'exact-leaf' };
    }
  }
  return { clicked: false };
}

// Total Trades used to be "Positions Count" off this same Charts page (a
// raw count of every closed trade, win or lose, however small) -- replaced
// per Tuan (2026-09-18): a string of near-zero-P/L% scratch trades was
// inflating that count without reflecting anything meaningful about actual
// trading activity. Now counts Closed Trades rows whose |P/L %| exceeds
// the "Trade Min PL %" Settings threshold instead (see
// fnScrapeClosedTradesPagePlPercents/fnClickClosedTradesTab/
// fnClickClosedTradesNextPage below, and the orchestration in
// scrapeAccount that drives them across every paginator page). That
// threshold itself is read from config.json's "trade-min-pl-pct" once per
// scan (see fnFetchTradeMinPlPct and its call site below) -- it's set on
// the trading-console dashboard, a different browser context from this
// extension with no shared localStorage, so config.json (already fetched
// cross-origin at moreleadnow.com/data/config.json, the same mirror
// RuleEditForm's rules live in) is the only channel between the two.

// Clicks the "Closed Trades" tab (the Charts page's default tab, per a
// live screenshot -- but explicit rather than assumed, since a stale
// selection from whatever tab a previous account's scrape left active
// could otherwise leak into this one). Same click-simulation pattern as
// fnClickStatisticsCard (a real pointerdown/mousedown/pointerup/mouseup/
// click sequence, not el.click() -- see that function's own history for
// why a synthetic click alone isn't reliable here).
function fnClickClosedTradesTab() {
  function simulateClick(el) {
    const rect = el.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
      const Ctor = type.startsWith('pointer') ? PointerEvent : MouseEvent;
      el.dispatchEvent(new Ctor(type, { bubbles: true, cancelable: true, clientX: x, clientY: y }));
    }
  }
  const all = document.querySelectorAll('body *');
  for (const el of all) {
    if (el.children.length === 0 && el.textContent.trim() === 'Closed Trades') {
      simulateClick(el.closest('button') || el);
      return { clicked: true };
    }
  }
  // RF Client Zone redesign (confirmed live 2026-11-27): the trades table
  // is now switched by a segmented control -- <div class="kx-seg"
  // aria-label="Trade list"> with Closed/Open/Pending buttons -- instead of
  // a "Closed Trades" tab.
  for (const b of document.querySelectorAll('[aria-label="Trade list"] button')) {
    if (b.textContent.trim() === 'Closed') {
      if (b.getAttribute('aria-pressed') !== 'true') simulateClick(b);
      return { clicked: true, via: 'kx-seg' };
    }
  }
  return { clicked: false };
}

// Finds the Closed Trades results table by its HEADER TEXT ("Order
// number" + "P/L %" columns), not by position among the page's <table>
// elements -- the Charts page also has a Symbols-ratio breakdown table
// with its own "P/L %" column (Symbol/Trades/Wins/Losses/P/L/P/L%), so
// index alone would silently read the wrong table. Reads every row's
// "P/L %" cell on the CURRENT paginator page only -- see
// fnClickClosedTradesNextPage for advancing to the next one.
// `firstOrderNumber` lets the caller detect a click that didn't actually
// advance the page (same first row as before) instead of double-counting.
function fnScrapeClosedTradesPagePlPercents() {
  const tables = document.querySelectorAll('table');
  for (const t of tables) {
    const headers = Array.from(t.querySelectorAll('thead th')).map((th) => th.textContent.trim());
    if (!headers.includes('Order number') || !headers.includes('P/L %')) continue;
    const plIdx = headers.indexOf('P/L %');
    const rows = Array.from(t.querySelectorAll('tbody tr'));
    const values = rows.map((tr) => {
      const cells = tr.querySelectorAll('td');
      const raw = cells[plIdx] ? cells[plIdx].textContent.trim() : '';
      const n = parseFloat(raw.replace('%', '').replace(',', ''));
      return Number.isFinite(n) ? n : null;
    });
    const firstCells = rows[0] ? rows[0].querySelectorAll('td') : null;
    return {
      found: true,
      values,
      firstOrderNumber: firstCells && firstCells[1] ? firstCells[1].textContent.trim() : null,
    };
  }
  return { found: false, values: [], firstOrderNumber: null };
}

// Clicks the Closed Trades table's PrimeReact paginator "next page" button
// (".p-paginator-next", a sibling of the table rather than a descendant --
// walks up to their shared container to find it). Returns clicked:false
// once it carries "p-disabled" (or the .disabled property), i.e. this
// already is the last page -- callers stop the loop on that, not on a
// fixed page count, so an account with more Closed Trades than one page
// (25 rows by default) still gets counted in full.
function fnClickClosedTradesNextPage() {
  function simulateClick(el) {
    const rect = el.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
      const Ctor = type.startsWith('pointer') ? PointerEvent : MouseEvent;
      el.dispatchEvent(new Ctor(type, { bubbles: true, cancelable: true, clientX: x, clientY: y }));
    }
  }
  const tables = document.querySelectorAll('table');
  let targetTable = null;
  for (const t of tables) {
    const headers = Array.from(t.querySelectorAll('thead th')).map((th) => th.textContent.trim());
    if (headers.includes('Order number') && headers.includes('P/L %')) { targetTable = t; break; }
  }
  if (!targetTable) return { clicked: false, reason: 'table-not-found' };
  let container = targetTable.parentElement;
  let nextBtn = null;
  for (let i = 0; i < 6 && container; i++) {
    nextBtn = container.querySelector('.p-paginator-next');
    if (nextBtn) break;
    container = container.parentElement;
  }
  if (!nextBtn) return { clicked: false, reason: 'paginator-not-found' };
  if (nextBtn.classList.contains('p-disabled') || nextBtn.disabled) {
    return { clicked: false, reason: 'last-page' };
  }
  simulateClick(nextBtn);
  return { clicked: true };
}

// Navigates back off the Charts page (an in-app route push, not a full
// page load) so scrapeAccount can resume on the account Details page it
// was already on -- same page fnClickRFTraderLogin needs next.
function fnGoBack() {
  window.history.back();
  return true;
}

// RF-Trader (a separate origin/SSO deep-link from RF Client Zone) always
// shows the account ID in its own header -- e.g. "22026427572022
// Silver-10,000 phase1", confirmed live via a real screenshot. Mirrors
// fnScrapeBalanceEquity's account-ID check on the RF Client Zone side,
// which this tab has none of on its own.
function fnVerifyRfTraderAccount(expectedAccountId) {
  const bodyText = document.body.innerText || document.body.textContent || '';
  return { accountIdFound: expectedAccountId ? bodyText.includes(expectedAccountId) : null };
}

function fnClickRFTraderLogin() {
  const candidates = Array.from(document.querySelectorAll('button, [role="button"], a'));
  // RF Client Zone redesign (confirmed live 2026-11-27) renamed the
  // account page's button to "Open RF Trader". Exact match only: the
  // sidebar also has a plain "RF Trader" link that goes somewhere else.
  for (const el of candidates) {
    if (el.textContent.trim() === 'RF-Trader Login' || el.textContent.trim() === 'Open RF Trader') {
      el.click();
      return true;
    }
  }
  for (const el of candidates) {
    if (el.textContent.includes('RF-Trader Login')) {
      el.click();
      return true;
    }
  }
  return false;
}

function fnDismissModals() {
  function clickByText(text, exact) {
    const all = document.querySelectorAll('button, [role="button"], a');
    for (const el of all) {
      const t = el.textContent.trim();
      if ((exact ? t === text : t.includes(text)) && el.offsetParent) {
        try {
          el.click();
          return true;
        } catch {
          // ignore
        }
      }
    }
    return false;
  }
  const installMarker = Array.from(document.querySelectorAll('*')).find(
    (el) => el.children.length === 0 && el.textContent.includes('Would you like to install the application?')
  );
  if (installMarker) clickByText('No', true);

  const labels = [
    'Close', 'Got it', 'I understand', 'I Agree', 'Agree', 'Accept', 'OK', 'Dismiss',
    'No thanks', 'Not now', 'Maybe later', 'Later', 'Skip for now', 'Continue in browser', 'Continue', 'Skip',
  ];
  for (const label of labels) clickByText(label, false);
  return true;
}

function fnCheckPositionsFrame() {
  const text = document.body.innerText || '';
  return {
    hasPositionsWord: text.includes('Positions'),
    hasHeaders: ['Volume', 'Margin', 'T/P', 'S/L'].some((h) => text.includes(h)),
    url: location.href,
  };
}

// Generic version of fnClickPositionsTab -- same two-strategy click (an
// actual [role="tab"] element first, falling back to any leaf element whose
// text matches exactly), just parameterized on the tab label instead of
// hardcoding "Positions".
function fnClickTabByText(tabText) {
  const roleTabs = document.querySelectorAll('[role="tab"]');
  for (const t of roleTabs) {
    if (t.textContent.trim() === tabText && t.offsetParent) {
      t.click();
      return 'role-tab';
    }
  }
  const all = document.querySelectorAll('body *');
  for (const el of all) {
    if (el.textContent.trim() === tabText && el.children.length <= 1 && el.offsetParent) {
      el.click();
      return 'text-match';
    }
  }
  return null;
}

function fnClickPositionsTab() {
  const roleTabs = document.querySelectorAll('[role="tab"]');
  for (const t of roleTabs) {
    if (t.textContent.trim() === 'Positions' && t.offsetParent) {
      t.click();
      return 'role-tab';
    }
  }
  const all = document.querySelectorAll('body *');
  for (const el of all) {
    if (el.textContent.trim() === 'Positions' && el.children.length <= 1 && el.offsetParent) {
      el.click();
      return 'text-match';
    }
  }
  return null;
}

// Forces the Contest stats panel's own "USD"/"%" display toggle (top-right
// of the Max Daily Drawdown/Max Drawdown bars) to USD before scraping --
// confirmed live 2026-11-18 that RF-Trader remembers whichever mode was
// last selected, so without this, fnScrapeContestStats's $ parsing would
// silently read percentages as dollars whenever a previous visit (or the
// user themselves) left it on "%". Idempotent via aria-pressed -- a no-op,
// not an extra click, when USD is already active.
function fnClickUsdToggle() {
  const btn = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'USD');
  if (!btn) return 'not-found';
  if (btn.getAttribute('aria-pressed') === 'true') return 'already-usd';
  btn.click();
  return 'clicked';
}

// Reads Initial Balance / Today's Starting Equity / Max Daily Drawdown /
// Max Drawdown / Profit Target off the "Contest stats" tab (same tab bar
// as "Positions", within the same frame -- see fnCheckPositionsFrame).
// Label-based, same tolerant "label and value either on the same line or
// the next one" approach as fnScrapeBalanceEquity, since this renders as
// plain DOM text (confirmed live), not canvas.
//
// RF-Trader's 2026-11 Contest stats redesign (confirmed live, screenshots
// + a direct innerText read) replaced the old "label / $ amount / N %,
// next label / $ amount / N %" 6-line pairs (Max Daily Drawdown+Today's
// Drawdown, Max Drawdown+Current Value) with a single "Used / allowed
// limit" bar per metric: a 5-line block (label, "<used> $", "/ <limit>
// $", "Used / allowed limit", "<used/limit ratio> %"). "Today's
// Drawdown"/"Current Value" no longer exist as their own labels at all --
// both are now just the first value of their block. readLimitBlock below
// reads that shape positionally; same "Max Drawdown can't collide with
// Max Daily Drawdown" safeguard as before (they diverge at the 6th
// character, "Max D[r]..." vs "Max D[a]ily...").
function fnScrapeContestStats() {
  function moneyVal(s) {
    if (!s) return '';
    const m = /-?\$?\s*[\d,]+(?:\.\d+)?/.exec(s);
    return m ? m[0].replace('$', '').replace(/,/g, '').trim() : '';
  }
  function pctVal(s) {
    if (!s) return '';
    const m = /-?[\d,]+(?:\.\d+)?/.exec(s);
    return m ? m[0].replace(/,/g, '').trim() : '';
  }
  // Derives a "ceiling as % of some base amount" figure ourselves instead
  // of reading it off the page's own "%" toggle view -- confirmed live
  // (2026-11-18/19, two different accounts) that RF-Trader's %-mode
  // figure for each ceiling field is exactly limit/base*100 for the right
  // base, so this is identical to what toggling to "%" and re-reading
  // would show, without the extra toggle round-trip (and without ever
  // leaving USD mode, which the used/limit $ amounts above depend on).
  // The base differs per field -- see each call site below: Max Daily
  // Drawdown's $ limit itself resets daily off Today's Starting Equity
  // (confirmed on account 22026430966691: a $2,025 limit against a
  // $40,000 Initial Balance but a $40,499.60 Today's Starting Equity --
  // 2025/40499.60 = 5.00%, matching the page's own %-mode reading exactly,
  // while 2025/40000 = 5.06% does not), so its % must use startingEquity,
  // not initialBalance. Max Drawdown/Profit Target are both pinned to the
  // original challenge size instead (confirmed: Max Drawdown's own $
  // limit was identically $4,000 on both a $40,000-Initial/$40,000-
  // Starting account AND a $40,000-Initial/$40,499.60-Starting account --
  // it did NOT scale with Starting Equity the way the daily one does), so
  // those two keep using initialBalance.
  function pctOfBase(amount, base) {
    const a = parseFloat(amount);
    const b = parseFloat(base);
    if (!Number.isFinite(a) || !Number.isFinite(b) || b === 0) return '';
    return String(Math.round((a / b) * 10000) / 100);
  }

  const text = document.body.innerText || document.body.textContent || '';
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);

  function valueAfterLabel(label) {
    for (let i = 0; i < lines.length; i++) {
      if (lines[i] === label) return lines[i + 1] || '';
      if (lines[i].startsWith(label)) {
        const rest = lines[i].slice(label.length).trim();
        return rest || lines[i + 1] || '';
      }
    }
    return '';
  }

  function readLimitBlock(labelPrefix) {
    const idx = lines.findIndex((l) => l.startsWith(labelPrefix));
    if (idx < 0) return { idx: -1, block: [], usedAmount: '', limitAmount: '', ratioPct: '', ratioLabelOk: false };
    // Confirmed live 2026-11-19 (account 22026430966691, currently up for
    // the day): RF-Trader inserts an extra "Above day-start equity: +X $"
    // (daily block) / "Above initial balance: +X $" (overall block) line
    // right after the label whenever equity is currently ABOVE that
    // metric's baseline -- i.e. there's no current loss on that metric at
    // all, so it says so instead of just showing "0.00 $" on its own.
    // This shifts the normally-fixed 5-line block to 6 lines, so this
    // skips that line (by prefix, not a fixed offset) rather than assuming
    // a constant position -- without this, the real used/limit $ amounts
    // one line later were silently read as if they were one position
    // earlier (e.g. the $0.00 "no drawdown today" line got read as the
    // LIMIT, zeroing out MaxDailyDrawdown/MaxDrawdownAmount for every
    // currently-profitable account).
    let cursor = idx + 1;
    if (/^Above /.test(lines[cursor] || '')) cursor += 1;
    const block = lines.slice(idx, cursor + 4);
    const ratioLabelOk = (lines[cursor + 2] || '').startsWith('Used / allowed limit');
    return {
      idx,
      block,
      usedAmount: moneyVal(lines[cursor]),
      limitAmount: moneyVal(lines[cursor + 1]),
      ratioPct: ratioLabelOk ? pctVal(lines[cursor + 3]) : '',
      ratioLabelOk,
    };
  }

  const initialBalance = moneyVal(valueAfterLabel('Initial Balance'));
  // Was "Starting Equity" pre-redesign; confirmed live 2026-11-18 the
  // label is now "Today's Starting Equity" -- same value/meaning, just
  // renamed (valueAfterLabel's startsWith check means the old label text
  // would no longer match at all, silently leaving this blank).
  const startingEquity = moneyVal(valueAfterLabel("Today's Starting Equity"));

  const dailyBlock = readLimitBlock('Max Daily Drawdown');
  const overallBlock = readLimitBlock('Max Drawdown');

  // Debug aid: if the daily block's used-amount line ever stops matching
  // (a further wording/shape change), show the text actually surrounding
  // "Max Daily Drawdown" so the real shape can be read off directly
  // instead of guessed blind -- same debugging pattern used throughout
  // this function pre-redesign.
  const maxDdContext = !dailyBlock.usedAmount && dailyBlock.idx >= 0 ? lines.slice(dailyBlock.idx, dailyBlock.idx + 8) : null;

  // Profit Target -- still its own simple label/value pair (confirmed
  // live), just no longer followed by its own "Current Value" sub-row the
  // way the two drawdown panels are (that concept seems to have moved
  // into the "Total gain" readout above it, which isn't consumed here).
  // Only the dollar amount was ever consumed (MainView's "A Target PL"
  // column, also feeding "A Target Equity" = InitialBalance + A Target
  // PL); profitTargetPct is derived the same way as the two ceiling %s
  // above.
  const profitTargetIdx = lines.findIndex((l) => l.startsWith('Profit Target'));
  const profitTarget = moneyVal(valueAfterLabel('Profit Target'));

  return {
    initialBalance,
    startingEquity,
    maxDailyDrawdown: dailyBlock.limitAmount,
    // Today's Starting Equity, not Initial Balance -- see pctOfBase's own
    // comment above for why.
    maxDailyDrawdownPct: pctOfBase(dailyBlock.limitAmount, startingEquity),
    todayDrawdown: dailyBlock.usedAmount,
    // Today's Drawdown as % of Today's Starting Equity (Tuan, 2026-11-19:
    // "I prefer ≈ 1.6%" over the page's own displayed ratio) -- NOT
    // dailyBlock.ratioPct (the page's own "Used / allowed limit" %, which
    // is Today's Drawdown / Max Daily Drawdown's $ LIMIT, a much bigger-
    // looking number for the same loss, e.g. 31.6% vs 1.6% on the same
    // $639 loss). This restores the pre-redesign definition (see the old
    // comment this replaced: "Today's Drawdown / Today's Starting
    // Equity"), which the UI redesign's own on-page % silently changed
    // away from.
    todayDrawdownPct: pctOfBase(dailyBlock.usedAmount, startingEquity),
    maxDrawdownAmount: overallBlock.limitAmount,
    maxDrawdownPct: pctOfBase(overallBlock.limitAmount, initialBalance),
    currentValueAmount: overallBlock.usedAmount,
    currentValuePct: overallBlock.ratioPct,
    profitTarget,
    profitTargetPct: pctOfBase(profitTarget, initialBalance),
    maxDdContext,
    // Fires whenever the positional read above didn't land on "Used /
    // allowed limit" as expected (line 4 of the block), so the real block
    // layout can be read off directly -- same debugging pattern as
    // maxDdContext.
    todayDrawdownPctContext: dailyBlock.idx >= 0 && !dailyBlock.ratioLabelOk ? dailyBlock.block : null,
    // Same debug aid as maxDdContext, but anchored on Max Drawdown -- fires
    // whenever the positional read above didn't land on "Used / allowed
    // limit" as expected.
    maxDrawdownContext: overallBlock.idx >= 0 && !overallBlock.ratioLabelOk ? overallBlock.block : null,
    // Fires when "Profit Target" itself was never found on the page at
    // all, so the raw surrounding text can be read off directly instead of
    // guessed blind -- same debugging pattern as maxDdContext/
    // maxDrawdownContext above.
    profitTargetContext: profitTargetIdx < 0 ? lines.slice(0, 20) : null,
  };
}

async function fnScrapePositions() {
  const ORDER_RE = /^#(\d+)\s+([A-Z]{3}\/[A-Z]{3})\s+(Buy|Sell)/i;
  function field(row, selector) {
    const el = row.querySelector(selector);
    return el ? el.textContent.trim() : '';
  }
  function money(s) {
    return (s || '').replace('$', '').replace(/,/g, '').trim();
  }
  function slTp(v) {
    const t = (v || '').trim();
    return !t || t === '-' || t === '--' || t === 'n/a' ? 'none' : t;
  }
  // Class-to-text map for one row's direct "*-info" cells -- lets a wrong
  // field mapping (e.g. StopLossPrice/TakeProfitPrice swapped) be confirmed directly
  // against the real class names instead of guessing blind, same technique
  // that found tastyfx's P/L column bug.
  function sampleCellMap(row) {
    const map = {};
    for (const cell of row.querySelectorAll('[class*="-info"]')) {
      const cls = Array.from(cell.classList).find((c) => c.endsWith('-info'));
      if (!cls || cls in map) continue;
      map[cls] = cell.textContent.trim();
    }
    return map;
  }
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // RF-Trader renders "UPL: --" as a placeholder until the live price feed
  // populates it, and .total-info (UPL+fee, rendered by the app itself, not
  // computed here) reflects that same not-ready state -- confirmed via a
  // real run where .total-info read as exactly the transaction fee alone
  // (e.g. "-1.76") because UPL was still "--" at the moment of scraping,
  // while every row whose UPL HAD populated scraped correctly. Poll a few
  // times rather than trusting the first read.
  function scrapeOnce() {
    const rows = document.querySelectorAll('lib-trade-line');
    const positions = [];
    let anyNotReady = false;
    for (const row of rows) {
      const orderText = field(row, '.order-info .main-info');
      const m = ORDER_RE.exec(orderText);
      if (!m) continue;
      const notReady = /UPL:\s*--/.test(field(row, '.pnl-info'));
      if (notReady) anyNotReady = true;
      positions.push({
        PosID: '#' + m[1],
        Symbol: m[2].toUpperCase(),
        Direction: m[3][0].toUpperCase() + m[3].slice(1).toLowerCase(),
        Size: field(row, '.volume-info .main-info').replace('lot', '').trim(),
        SizeUnit: 'lot',
        Opening: field(row, '.open-price-info .main-info'),
        Latest: field(row, '.price-info .main-info'),
        StopLossPrice: slTp(field(row, '.sl-info .main-info')),
        TakeProfitPrice: slTp(field(row, '.tp-info .main-info')),
        PositionPL: money(field(row, '.total-info .main-info')),
        _plNotReady: notReady,
      });
    }

    // RF-Trader's own summary bar shows Balance / UPL / Equity / Used
    // Margin / Free Margin directly -- read UPL (Unrealized P/L) as
    // AccountPL from there instead of computing Equity-Balance ourselves.
    const bodyText = document.body.innerText || '';
    const eqMatch = /Equity\s*\$?\s*([\d,]+\.\d{2})/.exec(bodyText);
    const uplMatch = /UPL\s*\$?\s*(-?[\d,]+\.\d{2})/.exec(bodyText);
    if (rows.length > 0 && !uplMatch) anyNotReady = true;

    return {
      positions,
      equity: eqMatch ? eqMatch[1].replace(/,/g, '') : '',
      accountPL: uplMatch ? uplMatch[1].replace(/,/g, '') : '',
      rowCount: rows.length,
      debugSample: positions.length === 0 && rows.length > 0 ? rows[0].outerHTML.slice(0, 1500) : null,
      sampleCellMap: rows.length > 0 ? sampleCellMap(rows[0]) : null,
      anyNotReady,
    };
  }

  // Confirmed live (2026-08-15) that the old ~4s budget (4 attempts x 1s)
  // wasn't just occasionally tight -- it failed for EVERY position in a
  // real scan, all four attempts exhausted, while the same account's UPL
  // was already populated and stable on a normal (focused, long-open) tab
  // moments later. Widened substantially rather than tweaked, since a
  // systemic full-scan failure implies the real gap is bigger than a
  // couple of seconds, not marginal.
  let result = scrapeOnce();
  let pollAttempts = 0;
  // anyNotReady (above) can only ever become true when rows.length > 0 --
  // both places that set it (a row's own "UPL: --" placeholder, and the
  // rows>0-but-no-summary-UPL-match fallback) require at least one
  // lib-trade-line row to already exist. A grid that hasn't rendered ANY
  // rows yet -- e.g. still mid-re-render right after fnClickPositionsTab
  // switched back from the Contest Stats tab a moment ago -- reads as
  // rowCount: 0 with anyNotReady staying false, so this loop never ran for
  // it: a real open position got accepted as "confirmed flat" off a single
  // read with zero retries. Confirmed live 2026-09-29 for RFR-509-47206 --
  // a scan reported rowCount: 0, pollAttempts: 0 for it at the same moment
  // it had a real, large open position (equity vs. balance and RF-Trader's
  // own Charts-page UPL both matched a real ~$2,700 floating loss).
  // One extra read (not the full 10-attempt budget below, which exists for
  // the slower live-price-feed case) covers a normal re-render without
  // meaningfully slowing down the many genuinely-flat accounts in a full
  // scan -- if it's STILL zero after that, treat it as a real "no open
  // positions" reading same as before.
  while ((result.anyNotReady || (result.rowCount === 0 && pollAttempts === 0)) && pollAttempts < 10) {
    await sleep(1500);
    result = scrapeOnce();
    pollAttempts += 1;
  }
  result.pollAttempts = pollAttempts;
  // Retries exhausted and a row's UPL still never populated -- its
  // .total-info is fee-only, not UPL+fee (see comment above scrapeOnce), so
  // trusting it would silently write a real-looking but wrong PositionPL
  // (confirmed live: RF-205-43891 scraped "-0.44", its transaction fee
  // alone, while the position's actual P&L was around -130). Surface it as
  // genuinely unknown instead, same 'n/a' convention used everywhere else
  // in this codebase for unavailable values.
  for (const p of result.positions) {
    if (p._plNotReady) p.PositionPL = 'n/a';
    delete p._plNotReady;
  }
  return result;
}

// ---- Orchestration ----

function money(s) {
  return (s || '').replace('$', '').replace(/,/g, '').trim();
}

// Number or null. Accepts money()'s output, including a leading "+"
// (Unrealized P/L shows as "+$338.44").
function num(s) {
  const n = parseFloat(String(s ?? '').replace(/,/g, ''));
  return Number.isFinite(n) ? n : null;
}

async function dismissRouteModal(tabId) {
  const tab = await chrome.tabs.get(tabId);
  if (!tab.url || !tab.url.includes('(modal:')) return;
  const cleanUrl = tab.url.replace(/\(modal:[^)]*\)/, '').replace(/\/$/, '');
  await chrome.tabs.update(tabId, { url: cleanUrl });
  await waitForTabComplete(tabId);
  await sleep(1000);
}

async function scrapeRfTraderPositions(tabId, expectedAccountId) {
  await sleep(1500);
  await dismissRouteModal(tabId);
  await sleep(500);
  await execInTab(tabId, fnDismissModals).catch(() => {});
  await sleep(500);

  // Confirmed live (account 22026427572022) that RF-Trader can silently
  // show a DIFFERENT account's position data with no error -- its own SSO
  // deep-link per account isn't guaranteed to land on the one just
  // requested. Bail out here rather than attributing another account's
  // real positions to this one; see fnVerifyRfTraderAccount.
  const verify = await execInTab(tabId, fnVerifyRfTraderAccount, [expectedAccountId]).catch(() => null);
  if (verify && verify.accountIdFound === false) {
    return {
      positions: [], equity: '',
      diag: { reason: 'rf-trader-account-mismatch', expected: expectedAccountId },
    };
  }

  let targetFrameId = null;
  let checkedFrames = [];
  for (let attempt = 0; attempt < 2 && targetFrameId === null; attempt++) {
    const frameResults = await execInAllFrames(tabId, fnCheckPositionsFrame).catch(() => []);
    checkedFrames = frameResults.map((r) => ({ frameId: r.frameId, ...(r.result || {}) }));
    // hasHeaders alone (Volume/Margin/T/P/S/L column headers) is a reliable
    // signal that this frame IS the trading grid -- confirmed by a real scan
    // where hasHeaders was true but hasPositionsWord was false (the "Positions"
    // tab label likely renders via CSS text-transform, so the literal DOM/
    // innerText case doesn't match a plain "Positions" substring check).
    // Prefer a frame with both, but don't require hasPositionsWord.
    const withBoth = checkedFrames.find((f) => f.hasPositionsWord && f.hasHeaders);
    const withHeaders = checkedFrames.find((f) => f.hasHeaders);
    const withWord = checkedFrames.find((f) => f.hasPositionsWord);
    const match = withBoth || withHeaders || withWord;
    if (match) {
      targetFrameId = match.frameId;
    } else {
      await sleep(1500);
    }
  }

  if (targetFrameId === null) {
    return { positions: [], equity: '', diag: { reason: 'no-positions-frame', checkedFrames } };
  }

  await execInFrame(tabId, targetFrameId, fnDismissModals).catch(() => {});
  const contestTabClickResult = await execInFrame(tabId, targetFrameId, fnClickTabByText, ['Contest stats']).catch(() => null);
  await sleep(1500);
  await execInFrame(tabId, targetFrameId, fnDismissModals).catch(() => {});
  // Force USD mode before scraping -- see fnClickUsdToggle's own comment.
  const usdToggleResult = await execInFrame(tabId, targetFrameId, fnClickUsdToggle).catch(() => null);
  await sleep(300);
  const contestStats = await execInFrame(tabId, targetFrameId, fnScrapeContestStats).catch(() => ({
    initialBalance: '', startingEquity: '', maxDailyDrawdown: '', maxDailyDrawdownPct: '',
    todayDrawdown: '', todayDrawdownPct: '',
    maxDrawdownAmount: '', maxDrawdownPct: '', currentValueAmount: '', currentValuePct: '',
    profitTarget: '', profitTargetPct: '',
    maxDdContext: null, todayDrawdownPctContext: null, maxDrawdownContext: null, profitTargetContext: null,
  }));

  const clickResult = await execInFrame(tabId, targetFrameId, fnClickPositionsTab).catch(() => null);
  await sleep(1500);
  await execInFrame(tabId, targetFrameId, fnDismissModals).catch(() => {});
  await sleep(500);

  const scraped = await execInFrame(tabId, targetFrameId, fnScrapePositions).catch((err) => ({
    positions: [], equity: '', rowCount: 0, error: String(err),
  }));

  return {
    positions: scraped.positions || [],
    equity: scraped.equity || '',
    accountPL: scraped.accountPL || '',
    initialBalance: contestStats.initialBalance || '',
    startingEquity: contestStats.startingEquity || '',
    maxDailyDrawdown: contestStats.maxDailyDrawdown || '',
    maxDailyDrawdownPct: contestStats.maxDailyDrawdownPct || '',
    todayDrawdown: contestStats.todayDrawdown || '',
    todayDrawdownPct: contestStats.todayDrawdownPct || '',
    maxDrawdownAmount: contestStats.maxDrawdownAmount || '',
    maxDrawdownPct: contestStats.maxDrawdownPct || '',
    currentValueAmount: contestStats.currentValueAmount || '',
    currentValuePct: contestStats.currentValuePct || '',
    profitTarget: contestStats.profitTarget || '',
    profitTargetPct: contestStats.profitTargetPct || '',
    diag: {
      targetFrameId,
      contestTabClickResult,
      usdToggleResult,
      clickResult,
      rowCount: scraped.rowCount,
      debugSample: scraped.debugSample,
      sampleCellMap: scraped.sampleCellMap,
      pollAttempts: scraped.pollAttempts,
      stillNotReady: scraped.anyNotReady,
      error: scraped.error,
      maxDdContext: contestStats.maxDdContext,
      todayDrawdownPctContext: contestStats.todayDrawdownPctContext,
      maxDrawdownContext: contestStats.maxDrawdownContext,
      profitTargetContext: contestStats.profitTargetContext,
    },
  };
}

async function scrapeAccount(scanTabId, acc, tradeMinPlPct, marketRates = {}) {
  await chrome.tabs.update(scanTabId, { url: REBELSFUNDING_URL });
  await waitForTabComplete(scanTabId);
  await waitForTextInTab(scanTabId, 'Details', 10000);

  // Every account processed so far in a live run happened to already be on
  // the default tab, so a tab switch that silently failed would never have
  // been caught -- landing on the DEFAULT tab's same tabIndex instead is
  // exactly the account-ID-mismatch failure mode this retries against.
  // Only worth retrying when an actual tab switch is involved; escalating
  // wait per attempt in case that tab's content just needs more time to
  // render than the default tab's did.
  let details = null;
  let tabClickResult = null;
  let lastFreshMatch = null;
  let lastFreshAccountCount = null;
  const attempts = acc.tab ? 3 : 1;
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (acc.tab) {
      tabClickResult = await execInTab(scanTabId, fnClickTab, [acc.tab]);
      await sleep(1000 * (attempt + 1));
    }
    // Re-parse the account list fresh, right here, instead of trusting
    // acc.tabIndex captured once at scan start -- RF Client Zone's account
    // ordering isn't guaranteed stable across every fresh page load (e.g.
    // an account can resort towards the top after being viewed earlier in
    // the same scan), so a stale index can point at a different account's
    // Details button by the time a later account's turn comes up.
    // Re-parsing immediately before the click uses the exact same DOM
    // state the click itself will act on, so the index can't go stale
    // between the two. (An earlier attempt at this fix tried matching each
    // Details button to an account ID by walking up its ancestors -- that
    // backfired: climbing enough levels to reach one account's own card
    // eventually reaches the container ALL cards share, whose text
    // contains every account ID, so it kept matching whichever button
    // came first in DOM order no matter which account was requested.)
    const freshAccounts = await execInTab(scanTabId, fnParseAccounts, [acc.tab]);
    const freshMatch = (freshAccounts || []).find((a) => a.account === acc.account);
    lastFreshMatch = freshMatch ? { account: freshMatch.account, tabIndex: freshMatch.tabIndex } : null;
    lastFreshAccountCount = (freshAccounts || []).length;
    await execInTab(scanTabId, fnClickDetailsAt, [freshMatch ? freshMatch.tabIndex : acc.tabIndex]);
    // "Details" click is an in-app route change, not a real page load --
    // poll for the new content instead of assuming a fixed delay is enough.
    await waitForTextInTab(scanTabId, 'Balance', 10000);
    // RF Client Zone redesign (confirmed live 2026-11-27): the Details page
    // animates Balance/Equity counting up from 0 over ~1.1s ($12,458 ->
    // $24,891 -> ... -> $40,302.61). Reading as soon as "Balance" appears
    // caught a mid-animation value (e.g. 1,429.17 on a $40K account), which
    // then made the dashboard's Max Loss % Per Trade check fire on every
    // account. Re-read until two reads 400ms apart agree (5s cap).
    details = await execInTab(scanTabId, fnScrapeBalanceEquity, [acc.account]);
    for (let settle = 0; settle < 12; settle++) {
      await sleep(400);
      const again = await execInTab(scanTabId, fnScrapeBalanceEquity, [acc.account]);
      const stable = again?.balance === details?.balance && again?.equity === details?.equity;
      details = again;
      // Must look like money too: the accounts list (still showing if the
      // Details route hasn't rendered yet) has its own "Balance" column
      // header, followed by the "Phase" header -- stable, but not a value.
      if (stable && /^-?\$?-?[\d,]+(\.\d+)?$/.test(details?.balance || '')) break;
    }
    if (details?.accountIdFound !== false) break; // matched, or verification wasn't possible either way

    if (attempt < attempts - 1) {
      // Currently sitting on whatever account's Details page this wrongly
      // landed on -- re-navigate to a clean dashboard before retrying
      // rather than clicking again from an already-wrong state.
      await chrome.tabs.update(scanTabId, { url: REBELSFUNDING_URL });
      await waitForTabComplete(scanTabId);
      await waitForTextInTab(scanTabId, 'Details', 10000);
    }
  }

  // If the account ID we expect still isn't anywhere on this Details page
  // after retrying, bail out rather than attributing another account's
  // real balance/positions to this one with no indication anything went
  // wrong.
  if (details?.accountIdFound === false) {
    return {
      rows: [_blankRowForAccount(acc)],
      diag: {
        reason: 'account-id-mismatch',
        expected: acc.account,
        balanceSeen: details?.balance,
        attempts,
        tabClickResult,
        // Whether the LAST attempt's fresh re-parse (right before the
        // click that landed here) actually found the expected account and
        // resolved a tabIndex for it, plus how many accounts it saw total
        // -- tells us whether fnClickDetailsAt clicked the index that
        // fresh parse handed it (a click/DOM-indexing bug) or whether the
        // fresh parse itself already failed to find/resolve the right
        // account (a parsing or resort-timing bug further upstream).
        lastFreshMatch,
        lastFreshAccountCount,
        mismatchContext: details?.mismatchContext,
      },
    };
  }
  const balance = money(details?.balance || acc.balance);
  let equity = money(details?.equity || '');

  // Account figures from this same Details page (see fnScrapeAccountRules).
  // An open trade shows up as Used margin > 0 or a non-zero Unrealized P/L;
  // accounts with neither skip the Statistics page entirely (Tuan,
  // 2026-11-27: only accounts with positions need the full read).
  const rules = (await execInTab(scanTabId, fnScrapeAccountRules).catch(() => null)) || {};
  const usedMarginNum = num(money(rules.usedMargin));
  const unrealizedNum = num(money(rules.unrealizedPL));
  const hasOpenPosition = (usedMarginNum !== null && usedMarginNum > 0) || (unrealizedNum !== null && unrealizedNum !== 0);
  let openTrades = null;

  // Total Trades ("A Trades") lives on this same Details page's
  // "Statistics" card -- click it, land on the Charts page, select Closed
  // Trades (its default tab, but selected explicitly rather than assumed),
  // then count that table's rows across every paginator page where
  // |P/L %| > tradeMinPlPct (the caller's config.json-sourced "Trade Min
  // PL %" setting, defaulting to 0.5 -- Tuan, 2026-09-18; see
  // fnScrapeClosedTradesPagePlPercents' comment for why this replaced the
  // old raw Positions Count read), then navigate back so the rest of this
  // function (RF-Trader Login click, etc.) resumes on the Details page as
  // before.
  let totalTrades = '';
  let totalTradesDiag = null;
  // Set when fnCheckNoTradesYet fires below -- a real open position (that's
  // the only way to reach this branch at all, see hasOpenPosition) with
  // nothing on RF Client Zone's own Statistics page to read it off. Forces
  // the RF-Trader SSO fallback below for THIS account only, regardless of
  // USE_RF_TRADER, per Tuan (2026-12-02, re: RCF-842-57529): "When 'No
  // trades found' but there is still Unrealized P/L != 0, we need to click
  // on 'Open RF Trader' button to scrape the open positions." RF-Trader's
  // own Positions tab doesn't care about closed-trade history, so it can
  // still give the real Symbol/Direction/SL/TP that Client Zone has none of
  // yet for an account like this.
  let needsRfTraderFallback = false;
  const statsCardClickResult = hasOpenPosition
    ? await execInTab(scanTabId, fnClickStatisticsCard).catch(() => null)
    : null;
  if (statsCardClickResult?.clicked) {
    await waitForTextInTab(scanTabId, 'Profit balance', 8000);
    // See fnCheckNoTradesYet's own comment -- an account can have a real
    // open position and still show this page's empty state if nothing has
    // closed yet, in which case there's no table/toggle here to read at
    // all. Checked once, up front, rather than letting the closed-trades
    // loop and fnScrapeOpenTrades each discover that the hard way.
    const noTradesYet = await execInTab(scanTabId, fnCheckNoTradesYet).catch(() => false);
    if (noTradesYet) {
      totalTrades = '0';
      openTrades = { found: false, reason: 'no-closed-trades-yet' };
      needsRfTraderFallback = true;
    } else {
      await execInTab(scanTabId, fnClickClosedTradesTab).catch(() => {});
      await sleep(500);
      const plPercents = [];
      let pageFound = false;
      let lastFirstOrderNumber = null;
      // 50-page safety cap (mirrors this file's other bounded retry loops) --
      // in practice every account seen so far fits on one 25-row page, this
      // just keeps a genuinely high-volume account from counting in full
      // instead of silently truncating at page 1.
      for (let page = 0; page < 50; page++) {
        let pageResult = await execInTab(scanTabId, fnScrapeClosedTradesPagePlPercents).catch(() => null);
        for (let attempt = 0; attempt < 2 && !pageResult?.found; attempt++) {
          await sleep(800);
          pageResult = await execInTab(scanTabId, fnScrapeClosedTradesPagePlPercents).catch(() => null);
        }
        if (!pageResult?.found) break;
        // Page 0 specifically: `found` only means the table's <thead> (with
        // the right headers) exists in the DOM -- PrimeReact can paint that
        // before all <tbody> rows have rendered, so a read taken right after
        // the "Closed Trades" tab click can catch it mid-populate and return
        // fewer rows than the page actually has (seen live: account
        // 22026427572022 read as 1 qualifying trade when the page actually
        // had 3 -- Tuan, 2026-09-21). Re-read once more a beat later and keep
        // whichever read has MORE rows: a fully-rendered table never loses
        // rows between two reads a few hundred ms apart, so the larger read
        // is always at least as complete.
        if (page === 0) {
          await sleep(500);
          const confirmResult = await execInTab(scanTabId, fnScrapeClosedTradesPagePlPercents).catch(() => null);
          if (confirmResult?.found && confirmResult.values.length > pageResult.values.length) {
            pageResult = confirmResult;
          }
        }
        pageFound = true;
        // Guards against double-counting: a next-page click that hadn't
        // actually re-rendered yet (or a paginator that reported "last page"
        // incorrectly) would otherwise re-read the same rows a second time.
        if (page > 0 && pageResult.firstOrderNumber === lastFirstOrderNumber) break;
        lastFirstOrderNumber = pageResult.firstOrderNumber;
        plPercents.push(...pageResult.values);
        const nextResult = await execInTab(scanTabId, fnClickClosedTradesNextPage).catch(() => null);
        if (!nextResult?.clicked) break;
        await sleep(600);
      }
      if (pageFound) {
        totalTrades = String(plPercents.filter((v) => v !== null && Math.abs(v) > tradeMinPlPct).length);
      } else {
        totalTradesDiag = { reason: 'closed-trades-table-not-found' };
      }
      // Same Statistics page: switch the trade list to Open and read the
      // positions there, instead of logging into RF-Trader for them.
      openTrades = await execInTab(scanTabId, fnScrapeOpenTrades).catch((err) => ({ found: false, reason: String(err) }));
    }
    await execInTab(scanTabId, fnGoBack).catch(() => {});
    await waitForTextInTab(scanTabId, 'Balance', 8000);
  } else if (hasOpenPosition) {
    totalTradesDiag = { reason: 'statistics-card-not-found' };
  }

  let positions = [];
  let accountPL = '';
  let initialBalance = '';
  let startingEquity = '';
  let maxDailyDrawdown = '';
  let maxDailyDrawdownPct = '';
  let todayDrawdown = '';
  let todayDrawdownPct = '';
  let maxDrawdownAmount = '';
  let maxDrawdownPct = '';
  let currentValueAmount = '';
  let currentValuePct = '';
  let profitTarget = '';
  let diag = null;

  // Account figures from the Details page's rule cards, in the same CSV
  // formats RF-Trader's Contest stats produced (checked against live rows,
  // 2026-11-27): Max Daily DD = daily % x today's starting equity, Max DD =
  // absolute % x initial balance, Profit Target = target % x initial
  // balance (blank on Funded, which has none), Today DD = how far equity
  // is below today's starting equity, Current Value = how far equity is
  // below the initial balance (both 0 when above).
  {
    const initialNum = num(money(rules.initialBalance));
    const startEqNum = num(money(rules.todayStartingEquity));
    const equityNum = num(equity);
    const dailyPct = num(rules.dailyDrawdownLimitPct);
    const absPct = num(rules.absoluteDrawdownLimitPct);
    const targetPct = num(rules.profitTargetPct);
    if (initialNum !== null) initialBalance = String(initialNum);
    if (startEqNum !== null) startingEquity = startEqNum.toFixed(2);
    if (dailyPct !== null) {
      maxDailyDrawdownPct = String(dailyPct);
      if (startEqNum !== null) maxDailyDrawdown = (startEqNum * dailyPct / 100).toFixed(2);
    }
    if (startEqNum !== null && startEqNum > 0 && equityNum !== null) {
      const td = Math.max(0, startEqNum - equityNum);
      todayDrawdown = td.toFixed(2);
      todayDrawdownPct = String(Number((td / startEqNum * 100).toFixed(2)));
    }
    if (absPct !== null) {
      maxDrawdownPct = String(absPct);
      if (initialNum !== null) maxDrawdownAmount = (initialNum * absPct / 100).toFixed(2);
    }
    if (initialNum !== null && equityNum !== null) {
      const cv = Math.max(0, initialNum - equityNum);
      currentValueAmount = cv.toFixed(2);
      const maxDd = num(maxDrawdownAmount);
      if (maxDd) currentValuePct = (cv / maxDd * 100).toFixed(2);
    }
    if (targetPct !== null && initialNum !== null) profitTarget = (initialNum * targetPct / 100).toFixed(2);
    if (unrealizedNum !== null) accountPL = unrealizedNum.toFixed(2);
  }

  // Positions from the Statistics page's Open list (fnScrapeOpenTrades).
  // The site only gives the account's total Unrealized P/L, not each
  // trade's, so with several open trades the total goes on the first and
  // the rest get 0 -- the dashboard sums them per symbol/account, so the
  // total still comes out right. Latest comes from market-server's rates.
  if (openTrades?.found) {
    const priceOrNone = (p) => (num(p) ? p : 'none');
    positions = openTrades.trades.map((t, i) => ({
      PosID: `#${t.orderNumber}`,
      Symbol: t.symbol,
      Direction: t.direction ? t.direction[0].toUpperCase() + t.direction.slice(1).toLowerCase() : '',
      Size: (t.volume.match(/[\d.]+/) || [''])[0],
      SizeUnit: /lot/i.test(t.volume) ? 'lot' : '',
      Opening: t.openPrice,
      Latest: marketRates[t.symbol] || '',
      StopLossPrice: priceOrNone(t.stopLoss),
      TakeProfitPrice: priceOrNone(t.takeProfit),
      PositionPL: i === 0 ? accountPL : '0.00',
    }));
  } else if (hasOpenPosition && openTrades?.reason !== 'no-closed-trades-yet') {
    diag = { reason: 'open-trades-not-read', detail: openTrades?.reason || 'statistics-page-not-opened' };
  }
  // openTrades.reason === 'no-closed-trades-yet': a real open position with
  // zero closed trades so far -- see fnCheckNoTradesYet's comment. Not a
  // scrape failure, so no diag here; the account's row still gets its real
  // Equity/AccountPL (already set above) via the !positions.length fallback
  // below, just without per-trade Symbol/SL/TP (RF Client Zone itself has
  // nothing to show for those yet).
  // waitForNewTab must start listening BEFORE the click, not after -- the
  // click's window.open() can fire (and the tabs.onCreated event with it)
  // synchronously within the same tick execInTab's own await resolves in,
  // so starting the listener afterward is a real race that dropped 5/7
  // accounts in a live run. Calling it here (unawaited) registers the
  // listener immediately; only the `await` below is deferred.
  const useRfTrader = USE_RF_TRADER || needsRfTraderFallback;
  const newTabPromise = useRfTrader ? waitForNewTab(scanTabId) : null;
  const clicked = useRfTrader ? await execInTab(scanTabId, fnClickRFTraderLogin) : false;
  if (!useRfTrader) {
    // Everything above already came from RF Client Zone's account page.
  } else if (clicked) {
    const rfTab = await newTabPromise;
    if (rfTab) {
      try {
        await waitForTabComplete(rfTab.id);
        // RF-Trader opens on "pcwebtrader.rf-trader.com/sign-in?Token=..."
        // and only redirects to the real terminal once its own JS validates
        // the SSO token -- a live scan showed 5/7 accounts still sitting on
        // that sign-in URL after scrapeRfTraderPositions's ~4s internal
        // frame-detection budget expired (diag.checkedFrames[0].url ending
        // in "/sign-in?Token=..."), while only the first 2 accounts
        // happened to redirect fast enough. Wait explicitly (up to 15s) for
        // the URL to move off /sign-in before starting frame detection,
        // rather than relying on that budget to cover this too.
        await waitForTabUrlChange(rfTab.id, (url) => !url.includes('/sign-in'), 15000);
        const result = await scrapeRfTraderPositions(rfTab.id, acc.account);
        positions = result.positions;
        diag = result.diag;
        if (result.equity) equity = result.equity;
        if (result.accountPL) accountPL = result.accountPL;
        if (result.initialBalance) initialBalance = result.initialBalance;
        if (result.startingEquity) startingEquity = result.startingEquity;
        if (result.maxDailyDrawdown) maxDailyDrawdown = result.maxDailyDrawdown;
        if (result.maxDailyDrawdownPct) maxDailyDrawdownPct = result.maxDailyDrawdownPct;
        if (result.todayDrawdown) todayDrawdown = result.todayDrawdown;
        if (result.todayDrawdownPct) todayDrawdownPct = result.todayDrawdownPct;
        if (result.maxDrawdownAmount) maxDrawdownAmount = result.maxDrawdownAmount;
        if (result.maxDrawdownPct) maxDrawdownPct = result.maxDrawdownPct;
        if (result.currentValueAmount) currentValueAmount = result.currentValueAmount;
        if (result.currentValuePct) currentValuePct = result.currentValuePct;
        if (result.profitTarget) profitTarget = result.profitTarget;
      } finally {
        // Awaited (not fire-and-forget) so the next account's flow can't
        // start while this tab is still mid-close.
        await chrome.tabs.remove(rfTab.id).catch(() => {});
      }
    } else {
      diag = { reason: 'rf-trader-tab-never-opened' };
    }
  } else {
    diag = { reason: 'rf-trader-login-button-not-found' };
  }
  // AccountPL is read directly from RF-Trader's own UPL figure (see
  // fnScrapePositions), not computed from Equity-Balance -- left blank if
  // RF-Trader couldn't be reached at all, rather than derived.

  // Confirmed live (Tuan, 2026-11-02) that a real Funded account's
  // "program" field is just its tier name ("Silver"/"Bronze"/etc, see
  // fnParseAccounts), never anything containing "fund" -- /fund/i against
  // acc.program always read 'No', even for real Funded accounts (RF
  // Client Zone's own "Funded" tab screenshot showed RCF-683-54097/
  // RCF-407-42579 as the 2 real Funded accounts, both misclassified this
  // way). acc.tab is the reliable signal instead -- 'Challenge'/'Funded'/
  // 'Free Trial', already captured per account by fnParseAccounts and
  // already relied on elsewhere in this file (see the acc.tab tab-click
  // logic above).
  const isRealMoney = acc.tab === 'Funded' ? 'Yes' : 'No';

  const base = {
    SnapshotDate: fmtDate(new Date()),
    Platform: 'RebelsFunding',
    AccountID: acc.account,
    AccountLabel: acc.program,
    // "1"/"2"/etc -- read straight off the RF Client Zone accounts list
    // (fnParseAccounts already captures this per account, right after
    // Balance in that page's own 5-line block; it just wasn't threaded
    // through to the CSV row until now). Not re-read from RF-Trader's own
    // header (which also shows it, e.g. "...Silver-10,000 phase1") since
    // the Client Zone list is already the source scrapeAccount trusts for
    // every other account-level field here (AccountLabel/Balance/etc).
    Phase: acc.phase || '',
    IsRealMoney: isRealMoney,
    Balance: balance,
    Equity: equity,
    AccountPL: accountPL,
    InitialBalance: initialBalance,
    TotalTrades: totalTrades,
    StartingEquity: startingEquity,
    MaxDailyDrawdown: maxDailyDrawdown,
    MaxDailyDrawdownPct: maxDailyDrawdownPct,
    TodayDrawdown: todayDrawdown,
    TodayDrawdownPct: todayDrawdownPct,
    MaxDrawdownAmount: maxDrawdownAmount,
    MaxDrawdownPct: maxDrawdownPct,
    CurrentValueAmount: currentValueAmount,
    CurrentValuePct: currentValuePct,
    ProfitTarget: profitTarget,
  };

  if (totalTradesDiag) diag = diag ? { ...diag, totalTradesDiag } : { totalTradesDiag };

  if (!positions.length) {
    return {
      rows: [{
        ...base, PosID: 'n/a', Symbol: 'n/a', Direction: 'n/a', Size: 'n/a', SizeUnit: 'n/a',
        Opening: 'n/a', Latest: 'n/a', StopLossPrice: 'none', TakeProfitPrice: 'none', PositionPL: accountPL,
      }],
      diag,
    };
  }

  return {
    rows: positions.map((p) => ({ ...base, ...p })),
    diag,
  };
}

function fmtDate(d) {
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${mm}-${dd}-${d.getFullYear()}`;
}

// Placeholder row for an account that WAS discovered on the dashboard (so
// its ID/program are real) but whose Details/positions couldn't be trusted
// for some other reason -- e.g. an account-ID mismatch, or the scrape
// throwing entirely. More informative than dropping the account's row
// silently: AccountID/AccountLabel stay real, only the balance/position
// fields are blank.
function _blankRowForAccount(acc) {
  return {
    SnapshotDate: fmtDate(new Date()), Platform: 'RebelsFunding', AccountID: acc.account,
    AccountLabel: acc.program, Phase: acc.phase || '', IsRealMoney: '', Balance: '', Equity: '', AccountPL: '',
    InitialBalance: '', TotalTrades: '', StartingEquity: '', MaxDailyDrawdown: '', MaxDailyDrawdownPct: '',
    TodayDrawdown: '', TodayDrawdownPct: '',
    MaxDrawdownAmount: '', MaxDrawdownPct: '', CurrentValueAmount: '', CurrentValuePct: '',
    PosID: '', Symbol: '', Direction: '', Size: '', SizeUnit: '', Opening: '', Latest: '',
    StopLossPrice: '', TakeProfitPrice: '', PositionPL: '',
  };
}

async function runFullScan() {
  await chrome.storage.local.set({ scanStatus: 'running', lastScanError: null, scanStartedAt: Date.now() });

  // Confirmed live (2026-08-15) that focused: false wasn't just a minor
  // slowdown -- 5/6 accounts in a real scan NEVER got a live UPL reading
  // even after widening the poll budget from ~4s to ~15s (every retry
  // exhausted, no partial progress), while the one account that DID
  // succeed did so instantly (no retries needed at all). That all-or-
  // nothing pattern means more waiting wasn't the fix; RF-Trader's live
  // price feed likely needs real focus to connect/update promptly, so this
  // trades the original "don't steal the user's foreground" goal for
  // actually getting real P&L data -- the window closing at scan end
  // should return focus to whatever was active before.
  const win = await chrome.windows.create({
    url: REBELSFUNDING_URL, type: 'normal', width: SCAN_WINDOW.width, height: SCAN_WINDOW.height, focused: true,
  });
  const [scanTab] = await chrome.tabs.query({ windowId: win.id });
  const scanTabId = scanTab.id;

  const diagnostics = [];
  try {
    await waitForTabComplete(scanTabId);
    await waitForTextInTab(scanTabId, 'Details', 10000).catch(() => {});

    const loggedIn = await execInTab(scanTabId, fnIsLoggedIn);
    if (!loggedIn) {
      await chrome.storage.local.set({
        scanStatus: 'error',
        lastScanError: 'Not logged in to RF Client Zone. Log in manually in a regular tab, then run the scan again.',
      });
      return;
    }

    const allAccounts = [];
    const seenIds = new Set();
    for (const tabLabel of ['Challenge', 'Funded']) {
      const clickResult = await execInTab(scanTabId, fnClickTab, [tabLabel]);
      if (!clickResult?.clicked) {
        diagnostics.push({ tab: tabLabel, reason: 'tab-click-failed' });
        continue;
      }
      await sleep(800);
      const accounts = await execInTab(scanTabId, fnParseAccounts, [tabLabel]);
      for (const acc of accounts || []) {
        if (!seenIds.has(acc.account)) {
          seenIds.add(acc.account);
          allAccounts.push(acc);
        }
      }
    }

    // Fetched once for the whole scan, not per account -- "Trade Min PL %"
    // doesn't change mid-scan, and every account's Total Trades count
    // should be measured against the same threshold anyway.
    const tradeMinPlPct = await fnFetchTradeMinPlPct();
    const marketRates = await fnFetchMarketRates();

    const active = allAccounts.filter((a) => a.status === 'Active');
    const rows = [];
    for (const acc of active) {
      try {
        const result = await scrapeAccount(scanTabId, acc, tradeMinPlPct, marketRates);
        rows.push(...result.rows);
        if (result.diag) diagnostics.push({ account: acc.account, ...result.diag });
      } catch (err) {
        diagnostics.push({ account: acc.account, reason: 'scrape-threw', error: String(err) });
        rows.push(_blankRowForAccount(acc));
      }
    }

    let writeError = null;
    try {
      const res = await fetch(`${SERVER_URL}/write`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': SERVER_AUTH },
        body: JSON.stringify({ platform: 'rebelsfunding', rows }),
      });
      const result = await res.json();
      if (!result.ok) writeError = result.error || 'server rejected scan';
    } catch (err) {
      writeError = `Could not reach local server: ${err.message}`;
    }

    await chrome.storage.local.set({
      scanStatus: writeError ? 'error' : 'done',
      lastScanError: writeError,
      lastScanTime: new Date().toISOString(),
      lastScanAccountCount: active.length,
      lastScanRowCount: rows.length,
      lastScanDiagnostics: diagnostics,
    });
  } catch (err) {
    await chrome.storage.local.set({
      scanStatus: 'error',
      lastScanError: String(err),
      lastScanDiagnostics: diagnostics,
    });
  } finally {
    chrome.windows.remove(win.id).catch(() => {});
  }
}

let scanTimerId = null;
function startScanTimer(minutes) {
  if (scanTimerId) clearInterval(scanTimerId);
  if (!minutes || minutes <= 0) return;
  scanTimerId = setInterval(() => runFullScan().catch(() => {}), minutes * 60 * 1000);
}

// A scan writes scanStatus: 'running' (with scanStartedAt) at the very
// start of runFullScan() and only ever clears it from inside that same
// function's catch/success paths. That's fine for a normal run, but if the
// browser/Mac gets restarted, Chrome is force-quit, or the extension is
// reloaded WHILE a scan is actually in flight, none of those paths ever
// run -- 'running' is a plain persisted value in chrome.storage.local, so
// it survives the restart and the popup is stuck showing "Scan running..."
// forever even though nothing is actually running (confirmed live 2026-09-
// 22: exactly this, after a Mac restart). No real scan takes anywhere
// close to STALE_SCAN_MS, so on every service-worker wake (this top-level
// code, which is what onStartup/onInstalled/on-demand wake all funnel
// through) treat a 'running' status older than that as abandoned and
// reset it rather than leaving the popup lying to the user.
const STALE_SCAN_MS = 10 * 60 * 1000;
chrome.storage.local.get(['scanIntervalMinutes', 'scanStatus', 'scanStartedAt'], (data) => {
  if (data.scanIntervalMinutes) startScanTimer(data.scanIntervalMinutes);
  if (data.scanStatus === 'running' && (!data.scanStartedAt || Date.now() - data.scanStartedAt > STALE_SCAN_MS)) {
    chrome.storage.local.set({
      scanStatus: 'error',
      lastScanError: 'Previous scan appears to have been interrupted (browser/Mac restarted, or Chrome was closed mid-scan). Click "Run Full Scan Now" to try again.',
    });
  }
});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.scanIntervalMinutes) {
    startScanTimer(changes.scanIntervalMinutes.newValue);
  }
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === 'RUN_SCAN_NOW') {
    runFullScan().then(() => sendResponse({ ok: true }));
    return true;
  }
  return false;
});
