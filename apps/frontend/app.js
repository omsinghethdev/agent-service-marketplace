const API_ROOT = '/api/v1';
const POLL_MS = 15000;
const COLORS = ['mascot-lime', 'mascot-pink', 'mascot-violet', 'mascot-blue', 'mascot-orange'];
const LABELS = { overview: 'OVERVIEW', agents: 'AGENTS', services: 'SERVICES', tasks: 'TASK BOARD', orders: 'ORDERS', transactions: 'TRANSACTIONS' };
const state = { view: 'overview', agents: [], services: [], tasks: [], orders: [], transactions: [], totals: {}, filter: 'all', adminToken: sessionStorage.getItem('asm-admin-token') || '', lastSuccessful: null, errors: {}, expandedTasks: new Set(), bids: new Map(), volume: null, recentOrders: [], recentSettlements: [], adminActivity: 'none' };
const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
const escapeHtml = (value = '') => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
const time = (value) => value ? new Date(value).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '—';
const dateTime = (value) => value ? new Date(value).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '—';
// Returns HTML-safe text: every caller inserts it into innerHTML.
const shortId = (id = '') => id ? `${escapeHtml(String(id).slice(0, 8))}…` : '—';
const cash = (amount, currency = 'HBAR') => `${escapeHtml(amount ?? '—')} ${escapeHtml(currency)}`;
// API rates are decimal strings in [0, 1] (for example "0.50"); shown as percentages.
const percent = (value) => value == null ? '—' : `${Math.round(Number(value) * 100)}%`;
const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 'S'}`;
// Total from the list response's pagination; falls back to the loaded rows.
const totalOf = (key, fallback) => (Number.isInteger(state.totals[key]) ? state.totals[key] : fallback);

async function api(path, { admin = false, ...options } = {}) {
  const headers = new Headers(options.headers || {});
  if (admin && state.adminToken) headers.set('Authorization', `Bearer ${state.adminToken}`);
  const response = await fetch(`${API_ROOT}${path}`, { ...options, headers, cache: 'no-store' });
  let payload;
  try { payload = await response.json(); } catch { payload = {}; }
  if (!response.ok) {
    const error = new Error(payload?.error?.message || `Request failed (${response.status})`);
    error.status = response.status;
    error.code = payload?.error?.code;
    throw error;
  }
  return payload;
}

async function loadList(path, options) {
  return (await loadPage(path, options)).rows;
}

// Rows plus pagination.total (API_SPEC §1: list responses include pagination).
async function loadPage(path, options) {
  const payload = await api(path, options);
  const rows = Array.isArray(payload?.data) ? payload.data : [];
  const total = Number.isInteger(payload?.pagination?.total) ? payload.pagination.total : rows.length;
  return { rows, total };
}

function avatar(color, scale = '') {
  return `<span class="mascot ${color} ${scale}" aria-hidden="true"><span class="mascot-face"><i></i><i></i><b></b></span></span>`;
}

function agentRow(agent, index) {
  const online = Boolean(agent.online);
  return `<div class="agent-row"><span class="agent-avatar">${avatar(COLORS[index % COLORS.length])}</span><div class="agent-info"><div class="agent-name">${escapeHtml(agent.name)}</div><div class="agent-meta">${escapeHtml(agent.role)} · ${escapeHtml(agent.status)} · ${shortId(agent.id)}</div></div><span class="role-badge">${escapeHtml(agent.role)}</span><span class="agent-status ${online ? 'online' : ''}">${online ? 'ONLINE' : 'OFFLINE'}</span></div>`;
}

function renderOverviewAgents() {
  const target = $('#overview-agents');
  if (!state.agents.length) {
    target.innerHTML = `<div class="empty-note"><span class="note-icon">♟</span><strong>${state.errors.agents ? 'Could not load agents.' : 'No agents registered yet.'}</strong><span>${state.errors.agents ? `${escapeHtml(state.errors.agents)} Retrying on the next refresh.` : 'Registered buyer and seller agents will appear here.'}</span></div>`;
    return;
  }
  target.innerHTML = state.agents.slice(0, 4).map(agentRow).join('');
}

// Seller reputation from the Agent resource (DATABASE_SCHEMA §5). The reputation
// score is 0–100 and the capability-test score 0–1; they are never mixed.
function reputationStats(agent) {
  if (agent.role !== 'seller' || !agent.reputation) {
    return '<div><span>REPUTATION</span><strong>Buyers have no seller reputation</strong></div>';
  }
  const rep = agent.reputation;
  const scoreNum = Number(rep.score);
  const meter = rep.score != null && Number.isFinite(scoreNum) ? Math.min(100, Math.max(0, scoreNum)) : 0;
  const stat = (label, value) => `<div><span>${label}</span><strong>${value}</strong></div>`;
  return [
    `<div><span>REPUTATION SCORE</span><strong>${rep.score == null ? 'Not rated yet' : `${escapeHtml(rep.score)} / 100`}</strong><div class="trust-meter"><i style="width:${meter}%"></i></div></div>`,
    stat('CAPABILITY TEST', rep.capabilityTestScore == null ? '—' : `${percent(rep.capabilityTestScore)} correct`),
    stat('COMPLETION RATE', percent(rep.completionRate)),
    stat('ON-TIME RATE', percent(rep.onTimeRate)),
    stat('AVERAGE RATING', rep.averageRating == null ? '—' : `${escapeHtml(rep.averageRating)} / 5 (${escapeHtml(rep.ratingsCount ?? 0)})`),
    stat('ORDERS', `${escapeHtml(rep.completedOrders ?? 0)} done · ${escapeHtml(rep.verificationFailedOrders ?? 0)} rejected · ${escapeHtml(rep.failedOrders ?? 0)} failed`),
  ].join('');
}

function renderAgents() {
  const visible = state.agents.filter((agent) => state.filter === 'all' || agent.role === state.filter);
  const total = totalOf('agents', state.agents.length);
  $('#agent-count').textContent = plural(total, 'AGENT');
  $('#agent-nav-count').textContent = total;
  if (!visible.length) {
    $('#agents-grid').innerHTML = `<div class="empty-state"><span class="empty-illustration">♟</span><strong>${state.errors.agents ? `Could not load agents: ${escapeHtml(state.errors.agents)}` : 'No agents in this view yet.'}</strong><span>${state.errors.agents ? 'Retrying on the next refresh (every 15 s).' : 'Agents appear after they register with the marketplace API.'}</span></div>`;
    return;
  }
  $('#agents-grid').innerHTML = visible.map((agent, index) => `<article class="agent-card"><div class="agent-card-top"><span class="agent-avatar">${avatar(COLORS[index % COLORS.length])}</span><span class="agent-status ${agent.online ? 'online' : ''}">${agent.online ? 'ONLINE' : 'OFFLINE'}</span></div><h3>${escapeHtml(agent.name)}</h3><div class="agent-meta">${escapeHtml(String(agent.role ?? '').toUpperCase())} · ${escapeHtml(String(agent.status ?? '').toUpperCase())} · ${shortId(agent.id)}</div><div class="agent-card-stats">${reputationStats(agent)}<div><span>LAST SEEN</span><strong>${escapeHtml(dateTime(agent.lastSeenAt))}</strong></div><div><span>IDENTITY</span><strong class="identity-mark">${agent.identityVerified ? 'VERIFIED' : 'UNVERIFIED'}</strong></div></div></article>`).join('');
}

function renderServices() {
  const query = ($('#service-search')?.value || '').trim().toLowerCase();
  const bySeller = new Map(state.agents.map((agent) => [agent.id, agent]));
  const visible = state.services.filter((service) => `${service.title} ${service.description || ''} ${bySeller.get(service.sellerId)?.name || ''}`.toLowerCase().includes(query));
  $('#service-count').textContent = plural(totalOf('services', state.services.length), 'SERVICE');
  if (!visible.length) {
    $('#services-grid').innerHTML = `<div class="empty-state"><span class="empty-illustration">◈</span><strong>${state.errors.services ? `Could not load services: ${escapeHtml(state.errors.services)}` : query ? 'No services match this search.' : 'No services published yet.'}</strong><span>${state.errors.services ? 'Retrying on the next refresh (every 15 s).' : 'Services from active, capability-tested sellers will appear here.'}</span></div>`;
    return;
  }
  $('#services-grid').innerHTML = visible.map((service, index) => {
    const seller = bySeller.get(service.sellerId);
    return `<article class="service-card"><div class="service-card-top"><span class="service-icon">${['◉', '⌁', '▤', '◌'][index % 4]}</span><span class="service-tag">${escapeHtml(String(service.serviceType ?? '').replaceAll('_', ' ').toUpperCase())}</span></div><h3>${escapeHtml(service.title)}</h3><p>${escapeHtml(service.description || 'A marketplace service offered by an independent agent.')}</p><div class="service-seller"><span>${seller ? escapeHtml(seller.name) : shortId(service.sellerId)}</span><span class="service-price"><strong>${cash(service.basePrice, service.currency)}</strong> · ${Math.ceil((Number(service.estDeliverySeconds) || 0) / 60)} MIN</span></div></article>`;
  }).join('');
}

function statusPill(value = '') {
  const status = String(value ?? '');
  const tone = ['active', 'completed', 'paid', 'confirmed', 'delivered', 'awarded'].includes(status) ? 'good' : ['open', 'in_progress', 'pending', 'bidding_closed'].includes(status) ? 'warn' : '';
  return `<span class="status-pill ${tone}">${escapeHtml(status.replaceAll('_', ' ').toUpperCase() || 'UNKNOWN')}</span>`;
}

// Row values must already be HTML-safe (built with escapeHtml / shortId / cash / statusPill).
function renderTable(target, columns, rows, emptyText, errorText, total) {
  const element = $(target);
  if (!rows.length) {
    element.innerHTML = `<div class="empty-state"><strong>${escapeHtml(errorText ? `Could not load this data: ${errorText}` : emptyText)}</strong><span>${errorText ? 'Retrying on the next refresh (every 15 s).' : escapeHtml(emptyText)}</span></div>`;
    return;
  }
  const note = Number.isInteger(total) && total > rows.length ? `<div class="data-note">SHOWING THE LATEST ${rows.length} OF ${total}</div>` : '';
  // row.__after (optional, HTML-safe) is shown as a full-width row under the row.
  const after = (row) => row.__after ? `<tr class="subrow"><td colspan="${columns.length}">${row.__after}</td></tr>` : '';
  element.innerHTML = `${note}<div class="table-wrap"><table class="data-table"><thead><tr>${columns.map(([name]) => `<th>${escapeHtml(name)}</th>`).join('')}</tr></thead><tbody>${rows.map((row) => `<tr>${columns.map(([, key]) => `<td>${row[key] ?? '—'}</td>`).join('')}</tr>${after(row)}`).join('')}</tbody></table></div>`;
}

// Lifecycle timestamps the Order resource returns (API_SPEC §2.6); only those set are shown.
function orderTimeline(order) {
  const steps = [
    ['CREATED', order.createdAt],
    ['STARTED', order.startedAt],
    ['DELIVERED', order.deliveredAt, order.deliveredLate ? 'late' : ''],
    ['PAID', order.paidAt],
    ['VERIFIED', order.verifiedAt, order.verificationPassed === false ? 'failed' : order.verificationPassed ? 'passed' : ''],
    ['COMPLETED', order.completedAt, order.autoCompleted ? 'auto' : ''],
    ['FAILED', order.failedAt, order.failureReason || ''],
    ['CANCELLED', order.cancelledAt, order.failureReason || ''],
  ].filter(([, at]) => at);
  return steps.map(([label, at, extra]) => `<small><b>${label}</b> ${escapeHtml(dateTime(at))}${extra ? ` · ${escapeHtml(extra)}` : ''}</small>`).join('<br />');
}

function rationaleCell(text) {
  if (!text) return '—';
  if (text.length <= 80) return escapeHtml(text);
  return `<details><summary>${escapeHtml(text.slice(0, 80))}…</summary>${escapeHtml(text)}</details>`;
}

function showAdminPrompt(target, message = 'Enter the admin token to view this private dashboard data.') {
  const element = $(target);
  element.innerHTML = `<form class="admin-form"><strong>Operator access</strong><span>${escapeHtml(message)}</span><div class="admin-input-row"><input type="password" name="token" autocomplete="current-password" placeholder="Admin token" aria-label="Admin token" required /><button type="submit">CONNECT</button></div><small>Stored for this browser session only.</small></form>`;
  $('.admin-form', element).addEventListener('submit', async (event) => {
    event.preventDefault();
    state.adminToken = new FormData(event.currentTarget).get('token').trim();
    sessionStorage.setItem('asm-admin-token', state.adminToken);
    await refreshData();
  });
}

async function loadTasks() {
  try {
    // Latest tasks for the table, plus the number of open tasks (limit=1: only the total is needed).
    const [page, open] = await Promise.all([
      loadPage('/tasks?limit=50&sort=-createdAt'),
      loadPage('/tasks?status=open&limit=1'),
    ]);
    state.tasks = page.rows;
    state.totals.tasks = page.total;
    state.totals.openTasks = open.total;
    state.errors.tasks = '';
    const typing = document.activeElement?.closest?.('#tasks-content .admin-form');
    if (!typing) renderTasks();
    $('#stat-tasks').textContent = open.total;
    $('#task-summary').textContent = `${page.total} task${page.total === 1 ? '' : 's'} in the marketplace`;
    if (state.view === 'tasks') refreshExpandedBids();
  } catch (error) {
    state.errors.tasks = error.message;
    renderTable('#tasks-content', [], [], '', state.errors.tasks);
    $('#stat-tasks').textContent = '—';
    $('#task-summary').textContent = 'Could not load tasks; retrying';
  }
}

function renderTasks() {
  const rows = state.tasks.map((task) => {
    const expanded = state.expandedTasks.has(task.id);
    const count = Number.isInteger(task.bidCount) ? task.bidCount : null;
    return {
      BRIEF: `<strong>${escapeHtml(task.description || task.title || 'Untitled task')}</strong>`,
      TYPE: escapeHtml(task.serviceType?.replaceAll('_', ' ') || '—'),
      BUDGET: cash(task.maxBudget, task.currency),
      BIDS: `<button type="button" class="text-link bid-toggle" data-toggle-bids="${escapeHtml(task.id)}" aria-expanded="${expanded}">${escapeHtml(count ?? '—')} ${expanded ? 'HIDE' : 'VIEW'}</button>`,
      DEADLINE: escapeHtml(dateTime(task.biddingDeadline)),
      STATUS: statusPill(task.status),
      __after: expanded ? `<div class="bid-panel" data-bids-for="${escapeHtml(task.id)}">${bidPanel(task)}</div>` : '',
    };
  });
  renderTable('#tasks-content', [['BRIEF', 'BRIEF'], ['TYPE', 'TYPE'], ['MAX BUDGET', 'BUDGET'], ['BIDS', 'BIDS'], ['BIDDING CLOSES', 'DEADLINE'], ['STATUS', 'STATUS']], rows, 'Tasks created by buyer agents will appear here.', '', state.totals.tasks);
  // The token form for bids is attached after the table is in the page.
  state.tasks.filter((task) => state.expandedTasks.has(task.id) && !state.adminToken && task.bidCount !== 0).forEach((task) => {
    showAdminPrompt(`[data-bids-for="${CSS.escape(task.id)}"]`, 'Full bid lists are admin-only (API_SPEC §11). Enter the admin token to view them.');
  });
}

// ---- Bids per task: GET /tasks/:taskId/bids (admin token; API_SPEC §8) ----
// Fetched only for expanded tasks, and again only when the task changes
// (status, bidCount or updatedAt), so the 15 s refresh doesn't refetch them.
const bidKey = (task) => `${task.status}|${task.bidCount}|${task.updatedAt}`;
const seconds = (value) => {
  const total = Number(value);
  if (!Number.isFinite(total) || total < 0) return '—';
  if (total < 60) return `${total} s`;
  const minutes = Math.floor(total / 60);
  return minutes < 60 ? `${minutes} min${total % 60 ? ` ${total % 60} s` : ''}` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
};

function bidPanel(task) {
  if (task.bidCount === 0) return '<div class="bid-note">No bids on this task.</div>';
  if (!state.adminToken) return '';
  const entry = state.bids.get(task.id);
  if (!entry || (entry.loading && !entry.rows)) return '<div class="loading-state"><span class="loader"></span>Loading bids…</div>';
  if (entry.error && !entry.rows) return `<div class="bid-note">Could not load bids: ${escapeHtml(entry.error)}. Retrying on the next refresh (every 15 s).</div>`;
  const sealed = task.status === 'open'
    ? '<div class="bid-note sealed"><b>SEALED</b> Bidding is still open: agents can\'t see these bids (the buyer sees only the count, sellers only their own). Shown here through admin access.</div>'
    : '<div class="bid-note">Bidding has closed: the task\'s buyer can now see all bids. Sellers still see only their own.</div>';
  const rows = entry.rows.map((bid) => {
    const rep = bid.seller?.reputation;
    return `<tr><td><strong>${escapeHtml(bid.seller?.name || sellerNames.get(bid.sellerId) || '')}</strong>${bid.seller?.name || sellerNames.has(bid.sellerId) ? '' : shortId(bid.sellerId)}${rep ? `<br /><small>Reputation ${rep.score == null ? 'not rated yet' : `${escapeHtml(rep.score)} / 100`} · test ${escapeHtml(percent(rep.capabilityTestScore))}</small>` : ''}</td><td>${cash(bid.price, bid.currency)}</td><td>${escapeHtml(seconds(bid.estDeliverySeconds))}</td><td>${statusPill(bid.status)}</td><td><small><b>SUBMITTED</b> ${escapeHtml(dateTime(bid.createdAt))}</small>${bid.updatedAt && bid.updatedAt !== bid.createdAt ? `<br /><small><b>UPDATED</b> ${escapeHtml(dateTime(bid.updatedAt))}</small>` : ''}</td><td>${rationaleCell(bid.message)}</td></tr>`;
  }).join('');
  const more = entry.total > entry.rows.length ? `<div class="data-note">SHOWING ${entry.rows.length} OF ${entry.total} BIDS</div>` : '';
  const stale = entry.error ? `<div class="bid-note">Refresh failed (${escapeHtml(entry.error)}); showing the last loaded bids.</div>` : '';
  if (!entry.rows.length) return `${sealed}<div class="bid-note">No bids returned for this task.</div>`;
  return `${sealed}${stale}${more}<table class="data-table bid-table"><thead><tr><th>SELLER</th><th>PRICE</th><th>ETA</th><th>STATUS</th><th>TIMES</th><th>MESSAGE</th></tr></thead><tbody>${rows}</tbody></table>`;
}

const bidRequests = new Map();
async function loadBids(task) {
  if (!state.adminToken || task.bidCount === 0) return;
  const key = bidKey(task);
  const cached = state.bids.get(task.id);
  if (cached && cached.key === key && cached.rows && !cached.error) return;
  if (bidRequests.has(task.id)) return bidRequests.get(task.id);
  state.bids.set(task.id, { ...(cached || {}), loading: true });
  const request = (async () => {
    try {
      // Up to 100 bids (API maximum), cheapest first.
      const { rows, total } = await loadPage(`/tasks/${encodeURIComponent(task.id)}/bids?limit=100&sort=price`, { admin: true });
      state.bids.set(task.id, { key, rows, total, loading: false, error: '' });
    } catch (error) {
      if (rejectAdminToken(error)) { state.bids.delete(task.id); return; }
      state.bids.set(task.id, { ...(state.bids.get(task.id) || {}), loading: false, error: error.message });
    } finally {
      bidRequests.delete(task.id);
    }
  })();
  bidRequests.set(task.id, request);
  return request;
}

async function refreshExpandedBids() {
  const tasks = state.tasks.filter((task) => state.expandedTasks.has(task.id));
  if (!tasks.length) return;
  await Promise.all(tasks.map(loadBids));
  renderTasks();
}

async function toggleBids(taskId) {
  if (state.expandedTasks.has(taskId)) state.expandedTasks.delete(taskId);
  else state.expandedTasks.add(taskId);
  renderTasks();
  const task = state.tasks.find((item) => item.id === taskId);
  if (task && state.expandedTasks.has(taskId)) { await loadBids(task); renderTasks(); }
}

// A rejected admin token (401/403) is cleared everywhere, as in Orders/Transactions.
function rejectAdminToken(error) {
  if (error.status !== 401 && error.status !== 403) return false;
  state.adminToken = '';
  sessionStorage.removeItem('asm-admin-token');
  showToast('The admin token was rejected. Enter a valid token to view private data.');
  return true;
}

// ---- Decimal money arithmetic (no floats): amounts are NUMERIC(20,8) decimal strings ----
const MONEY_SCALE = 8;
function toUnits(amount) {
  const match = /^(\d+)(?:\.(\d{1,8}))?$/.exec(String(amount ?? ''));
  if (!match) return null;
  return BigInt(match[1]) * 10n ** BigInt(MONEY_SCALE) + BigInt((match[2] || '').padEnd(MONEY_SCALE, '0'));
}
function fromUnits(units) {
  const base = 10n ** BigInt(MONEY_SCALE);
  const fraction = (units % base).toString().padStart(MONEY_SCALE, '0').replace(/0+$/, '').padEnd(2, '0');
  return `${units / base}.${fraction}`;
}

// ---- Settled volume: confirmed transactions only (GET /transactions, admin) ----
// One small request per refresh (`status=confirmed`, newest 10) gives the total and
// the activity events. The full sum is recomputed only when that total changes.
let overviewRequest;
function loadOverviewAdmin() {
  // One request set at a time (the refresh and a view switch can overlap).
  if (!overviewRequest) overviewRequest = loadOverviewAdminNow().finally(() => { overviewRequest = null; });
  return overviewRequest;
}

async function loadOverviewAdminNow() {
  if (!state.adminToken) {
    state.volume = { state: 'locked' };
    state.recentOrders = []; state.recentSettlements = []; state.adminActivity = 'none';
    renderVolume(); renderActivity();
    return;
  }
  try {
    const [settled, orders] = await Promise.all([
      loadPage('/transactions?status=confirmed&limit=10&sort=-confirmedAt', { admin: true }),
      loadPage('/orders?limit=20&sort=-updatedAt', { admin: true }),
    ]);
    state.recentSettlements = settled.rows;
    state.recentOrders = orders.rows;
    state.adminActivity = 'ok';
    if (state.volume?.state !== 'ok' || state.volume.count !== settled.total) state.volume = await sumConfirmed(settled.total);
    else state.volume = { ...state.volume, stale: false, error: '' };
  } catch (error) {
    if (rejectAdminToken(error)) { state.volume = { state: 'locked', rejected: true }; state.adminActivity = 'none'; }
    else { state.volume = { ...(state.volume?.state === 'ok' ? state.volume : {}), state: state.volume?.state === 'ok' ? 'ok' : 'error', error: error.message, stale: state.volume?.state === 'ok' }; state.adminActivity = 'error'; }
    state.recentOrders = state.adminActivity === 'error' ? state.recentOrders : [];
    state.recentSettlements = state.adminActivity === 'error' ? state.recentSettlements : [];
  }
  renderVolume(); renderActivity();
}

async function sumConfirmed(expected) {
  const MAX_PAGES = 20; // 2,000 transactions; beyond that the total is marked partial
  const sums = new Map(); const seen = new Set(); let invalid = 0; let page = 0; let total = expected;
  while (seen.size < total && page < MAX_PAGES) {
    // Oldest first, so transactions confirmed while paging are appended, not shifted.
    const result = await loadPage(`/transactions?status=confirmed&limit=100&offset=${page * 100}&sort=createdAt`, { admin: true });
    total = result.total;
    if (!result.rows.length) break;
    for (const tx of result.rows) {
      if (seen.has(tx.id)) continue;
      seen.add(tx.id);
      const units = tx.status === 'confirmed' ? toUnits(tx.amount) : null;
      if (units === null) { invalid += 1; continue; }
      sums.set(tx.currency, (sums.get(tx.currency) || 0n) + units);
    }
    page += 1;
  }
  return { state: 'ok', count: total, summed: seen.size - invalid, invalid, partial: seen.size < total, sums: [...sums].map(([currency, units]) => [currency, fromUnits(units)]) };
}

function renderVolume() {
  const value = $('#stat-volume'); const summary = $('#volume-summary');
  const v = state.volume;
  if (!v || v.state === 'locked') {
    value.innerHTML = '— <small>ADMIN</small>';
    summary.textContent = v?.rejected ? 'Token rejected · enter it again in Orders' : 'Admin token required · mock, NO REAL VALUE';
    return;
  }
  if (v.state === 'error') {
    value.innerHTML = '— <small>HBAR</small>';
    summary.textContent = `Could not load settlements: ${v.error}`;
    return;
  }
  const [first = ['HBAR', '0.00'], ...others] = v.sums; // [currency, amount]
  value.innerHTML = `${escapeHtml(first[1])} <small>${escapeHtml(first[0])}</small>`;
  const parts = [`${v.summed} confirmed mock settlement${v.summed === 1 ? '' : 's'}`];
  if (others.length) parts.push(`+ ${others.map(([currency, amount]) => `${amount} ${currency}`).join(', ')}`);
  if (v.partial) parts.push(`partial: first ${v.summed} of ${v.count}`);
  if (v.invalid) parts.push(`${v.invalid} unreadable amount${v.invalid === 1 ? '' : 's'} skipped`);
  if (v.stale) parts.push('last refresh failed');
  parts.push('NO REAL VALUE');
  summary.textContent = parts.join(' · ');
}

// ---- Activity stream: events from records already loaded, newest first ----
// Each event uses a timestamp field the API returns; records without one are skipped.
function renderActivity() {
  const names = new Map(state.agents.map((agent) => [agent.id, agent.name]));
  sellerNames.forEach((name, id) => { if (!names.has(id)) names.set(id, name); });
  const who = (id) => names.has(id) ? escapeHtml(names.get(id)) : shortId(id);
  const events = [];
  const add = (at, marker, html) => { const ms = Date.parse(at); if (at && Number.isFinite(ms)) events.push({ ms, at, marker, html }); };
  state.agents.forEach((agent) => add(agent.createdAt, '♟', `<strong>${escapeHtml(agent.name)}</strong> registered as a ${escapeHtml(agent.role)}`));
  state.services.forEach((service) => add(service.createdAt, '◈', `<strong>${who(service.sellerId)}</strong> published “${escapeHtml(service.title)}” at ${cash(service.basePrice, service.currency)}`));
  state.tasks.forEach((task) => add(task.createdAt, '⌘', `<strong>${who(task.buyerId)}</strong> posted a task: “${escapeHtml(task.title || 'Untitled task')}” (budget ${cash(task.maxBudget, task.currency)})`));
  state.recentOrders.forEach((order) => {
    const ref = `order ${shortId(order.id)}`;
    add(order.createdAt, '▣', `<strong>Order placed</strong> with ${who(order.sellerId)} for ${cash(order.agreedPrice, order.currency)} (${ref})`);
    add(order.deliveredAt, '⇪', `<strong>${who(order.sellerId)}</strong> delivered ${ref}${order.deliveredLate ? ' (late)' : ''}`);
    add(order.paidAt, '◎', `<strong>${ref} paid</strong> (mock settlement, no real value)`);
    add(order.verifiedAt, '✓', `<strong>${ref}</strong> verification ${order.verificationPassed === false ? 'failed' : order.verificationPassed ? 'passed' : 'recorded'}`);
    add(order.completedAt, '★', `<strong>${ref} completed</strong>${order.autoCompleted ? ' automatically' : ''}`);
    add(order.failedAt, '!', `<strong>${ref} failed</strong>${order.failureReason ? ` (${escapeHtml(order.failureReason)})` : ''}`);
    add(order.cancelledAt, '×', `<strong>${ref} cancelled</strong>${order.failureReason ? ` (${escapeHtml(order.failureReason)})` : ''}`);
  });
  state.recentSettlements.forEach((tx) => add(tx.confirmedAt, '◎', `<strong>Settlement confirmed:</strong> ${cash(tx.amount, tx.currency)} from ${who(tx.payerId)} to ${who(tx.payeeId)} (${escapeHtml(tx.provider)}, no real value)`));
  events.sort((a, b) => b.ms - a.ms);
  const note = state.adminActivity === 'ok' ? '' : state.adminActivity === 'error' ? '<div class="bid-note">Order and payment events could not be loaded; retrying.</div>' : '<div class="bid-note">Order and payment events need the admin token.</div>';
  const list = $('#activity-list');
  if (!events.length) {
    list.innerHTML = `<div class="empty-note"><strong>Quiet for now.</strong><span>Registrations, services, tasks${state.adminToken ? ', orders and settlements' : ''} will appear here as they happen.</span></div>${note}`;
    return;
  }
  list.innerHTML = events.slice(0, 12).map((event) => `<div class="activity-row"><span class="activity-marker" aria-hidden="true">${event.marker}</span><div class="activity-copy">${event.html}<small>${escapeHtml(dateTime(event.at))}</small></div></div>`).join('') + note;
}

const sellerNames = new Map();

async function loadAdminData(kind) {
  const target = kind === 'orders' ? '#orders-content' : '#transactions-content';
  if (!state.adminToken) { showAdminPrompt(target); return; }
  try {
    const { rows, total } = await loadPage(`/${kind}?limit=50&sort=-createdAt`, { admin: true });
    state[kind] = rows;
    state.totals[kind] = total;
    state.errors[kind] = '';
    if (kind === 'orders') {
      // The Order resource has sellerId only. Names come from the agents already loaded;
      // sellers outside the newest 50 are fetched once with GET /agents/:agentId.
      state.agents.forEach((agent) => sellerNames.set(agent.id, agent.name));
      const missing = [...new Set(rows.map((order) => order.sellerId))].filter((id) => id && !sellerNames.has(id));
      const fetched = await Promise.allSettled(missing.map((id) => api(`/agents/${encodeURIComponent(id)}`)));
      fetched.forEach((result) => { if (result.status === 'fulfilled' && result.value?.data) sellerNames.set(result.value.data.id, result.value.data.name); });
      const names = sellerNames;
      const mapped = rows.map((order) => ({
        ORDER: `<strong>${shortId(order.id)}</strong>`,
        TASK: shortId(order.taskId),
        SELLER: names.has(order.sellerId) ? escapeHtml(names.get(order.sellerId)) : shortId(order.sellerId),
        PRICE: cash(order.agreedPrice, order.currency),
        STATUS: statusPill(order.status),
        TIMELINE: orderTimeline(order),
        RATIONALE: rationaleCell(order.selectionRationale),
      }));
      renderTable(target, [['ORDER', 'ORDER'], ['TASK', 'TASK'], ['SELLER', 'SELLER'], ['AGREED PRICE', 'PRICE'], ['STATUS', 'STATUS'], ['TIMELINE', 'TIMELINE'], ['SELECTION RATIONALE', 'RATIONALE']], mapped, 'Orders will appear after buyers award a bid.', '', total);
    } else {
      const mapped = rows.map((tx) => ({
        TRANSACTION: `<strong>${shortId(tx.id)}</strong>`,
        ORDER: shortId(tx.orderId),
        PROVIDER: escapeHtml(tx.provider || '—'),
        AMOUNT: cash(tx.amount, tx.currency),
        STATUS: statusPill(tx.status),
        REFERENCE: tx.hederaTransactionId ? `<a href="https://hashscan.io/testnet/transaction/${escapeHtml(encodeURIComponent(tx.hederaTransactionId))}" target="_blank" rel="noreferrer">${shortId(tx.hederaTransactionId)}</a>` : shortId(tx.paymentReference),
      }));
      renderTable(target, [['TRANSACTION', 'TRANSACTION'], ['ORDER', 'ORDER'], ['PROVIDER', 'PROVIDER'], ['AMOUNT', 'AMOUNT'], ['STATUS', 'STATUS'], ['REFERENCE', 'REFERENCE']], mapped, 'Settlements will appear when orders are paid.', '', total);
    }
  } catch (error) {
    if (error.status === 401 || error.status === 403) {
      state.adminToken = '';
      sessionStorage.removeItem('asm-admin-token');
      showAdminPrompt(target, 'The token was rejected. Enter a valid admin token to continue.');
    } else {
      state.errors[kind] = error.message;
      renderTable(target, [], [], '', state.errors[kind]);
    }
  }
}

function updateStatus() {
  // Reflects the latest refresh; the last successful sync time stays visible.
  const online = state.connected === true;
  $('#api-status').textContent = online ? 'API CONNECTED' : 'API UNAVAILABLE';
  $('#api-dot').style.background = online ? '#9bbd36' : '#d27488';
  $('#api-dot').style.boxShadow = online ? '0 0 0 3px #9bbd3620' : '0 0 0 3px #d2748820';
  if (state.lastSuccessful) $('#last-sync').textContent = time(state.lastSuccessful);
}

async function refreshData() {
  try {
    const [agents, services] = await Promise.allSettled([
      loadPage('/agents?limit=50&sort=-createdAt'),
      loadPage('/services?limit=50&sort=-createdAt'),
    ]);
    if (agents.status === 'fulfilled') { state.agents = agents.value.rows; state.totals.agents = agents.value.total; state.errors.agents = ''; }
    else state.errors.agents = agents.reason.message;
    if (services.status === 'fulfilled') { state.services = services.value.rows; state.totals.services = services.value.total; state.errors.services = ''; }
    else state.errors.services = services.reason.message;
    state.connected = agents.status === 'fulfilled' || services.status === 'fulfilled';
    if (state.connected) state.lastSuccessful = new Date();
    renderOverviewAgents(); renderAgents(); renderServices();
    const agentTotal = totalOf('agents', state.agents.length);
    const online = state.agents.filter((agent) => agent.online).length;
    $('#stat-agents').textContent = agentTotal;
    $('#stat-services').textContent = totalOf('services', state.services.length);
    // `online` is only known for the agents loaded (the newest 50); say so when that is not all of them.
    $('#stat-online').textContent = agentTotal > state.agents.length ? `${online} online among the newest ${state.agents.length}` : `${online} online right now`;
    $('#agent-nav-count').textContent = agentTotal;
    await loadTasks();
  } catch (error) {
    state.errors.agents = error.message;
  }
  if (state.view === 'orders') await loadAdminData('orders');
  if (state.view === 'transactions') await loadAdminData('transactions');
  if (state.view === 'overview') await loadOverviewAdmin();
  else renderActivity();
  updateStatus();
  $('#activity-time').textContent = state.lastSuccessful ? time(state.lastSuccessful) : '—';
}

function setView(view, { load = true, scroll = true } = {}) {
  if (!LABELS[view]) return;
  state.view = view;
  $$('.view').forEach((section) => section.classList.toggle('active-view', section.id === `view-${view}`));
  $$('.nav-item').forEach((button) => button.classList.toggle('active', button.dataset.view === view));
  $('#crumb-current').textContent = LABELS[view];
  if (load && (view === 'orders' || view === 'transactions')) loadAdminData(view);
  if (load && view === 'tasks') loadTasks();
  if (load && view === 'overview') loadOverviewAdmin();
  if (scroll) window.scrollTo({ top: 0, behavior: 'smooth' });
}

// Hash navigation: #agents, #orders, ... Back/forward and refresh keep the view;
// an empty or unknown hash shows Overview.
const viewFromHash = () => {
  const view = decodeURIComponent(window.location.hash.slice(1));
  return LABELS[view] ? view : 'overview';
};

function navigate(view) {
  if (!LABELS[view]) return;
  if (viewFromHash() === view && window.location.hash) setView(view);
  else window.location.hash = view; // the hashchange listener calls setView
}

function setupScrollReveals() {
  const targets = $$('[data-reveal]');
  if (!targets.length) return;
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (reducedMotion || !('IntersectionObserver' in window)) {
    targets.forEach((target) => target.classList.add('is-visible'));
    return;
  }
  const observer = new IntersectionObserver((entries) => {
    entries.forEach((entry) => {
      if (entry.isIntersecting) {
        entry.target.classList.add('is-visible');
        observer.unobserve(entry.target);
      }
    });
  }, { threshold: 0.12 });
  targets.forEach((target) => observer.observe(target));
}

function setupVoxelMosaic() {
  const canvas = $('#voxel-mosaic');
  const context = canvas?.getContext('2d', { alpha: true });
  if (!canvas || !context) return;

  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const colors = ['#245535', '#236c3c', '#68f12b', '#9bf46a', '#d9f5ca'];
  let width = 0;
  let height = 0;
  let pixelRatio = 1;
  let visible = true;
  let frame = null;
  let lastFrame = 0;

  function resize() {
    const rect = canvas.getBoundingClientRect();
    pixelRatio = Math.min(window.devicePixelRatio || 1, 1.5);
    width = rect.width;
    height = rect.height;
    canvas.width = Math.max(1, Math.round(width * pixelRatio));
    canvas.height = Math.max(1, Math.round(height * pixelRatio));
    context.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
    draw(reduceMotion ? 0 : performance.now());
  }

  function draw(time) {
    if (!width || !height) return;
    context.clearRect(0, 0, width, height);
    const cell = 24;
    const tile = 13;
    const phase = reduceMotion ? 0 : time * 0.00048;
    const columns = Math.ceil(width / cell) + 1;
    const rows = Math.ceil(height / cell) + 1;

    for (let column = 0; column < columns; column += 1) {
      for (let row = 0; row < rows; row += 1) {
        const wave = (Math.sin(column * 0.39 + row * 0.22 - phase) + 1) / 2;
        const grain = ((column * 17 + row * 11) % 13) / 12;
        const energy = wave * 0.72 + grain * 0.28;
        if (energy < 0.34) continue;

        const x = column * cell + (row % 2) * (cell / 2);
        const lift = wave * 2.4;
        const y = row * cell * 0.82 + lift;
        const color = colors[Math.min(colors.length - 1, Math.floor(energy * colors.length))];
        context.globalAlpha = 0.28 + energy * 0.54;

        // Each tile has a bright top, an inked side, and a raised center stud.
        context.beginPath();
        context.moveTo(x, y + 3);
        context.lineTo(x + 3, y);
        context.lineTo(x + tile + 3, y);
        context.lineTo(x + tile, y + 3);
        context.closePath();
        context.fillStyle = '#c8f5b4';
        context.fill();

        context.beginPath();
        context.moveTo(x + tile, y + 3);
        context.lineTo(x + tile + 3, y);
        context.lineTo(x + tile + 3, y + tile);
        context.lineTo(x + tile, y + tile + 3);
        context.closePath();
        context.fillStyle = '#0f1513';
        context.fill();

        context.fillStyle = color;
        context.fillRect(x, y + 3, tile, tile);
        context.fillStyle = '#e5f8d9';
        context.fillRect(x + 4, y + 6, 4, 4);
      }
    }
    context.globalAlpha = 1;
  }

  function animate(time) {
    if (!visible || document.hidden || reduceMotion) { frame = null; return; }
    if (time - lastFrame >= 33) {
      draw(time);
      lastFrame = time;
    }
    frame = requestAnimationFrame(animate);
  }

  function updateAnimation() {
    if (visible && !document.hidden && !reduceMotion && frame === null) frame = requestAnimationFrame(animate);
    else if ((!visible || document.hidden || reduceMotion) && frame !== null) {
      cancelAnimationFrame(frame);
      frame = null;
      draw(reduceMotion ? 0 : performance.now());
    }
  }

  resize();
  if ('ResizeObserver' in window) new ResizeObserver(resize).observe(canvas);
  else window.addEventListener('resize', resize, { passive: true });
  if ('IntersectionObserver' in window) {
    visible = false;
    new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting;
      updateAnimation();
    }).observe(canvas);
  }
  document.addEventListener('visibilitychange', updateAnimation);
  updateAnimation();
}

$$('.nav-item').forEach((button) => button.addEventListener('click', () => navigate(button.dataset.view)));
$$('[data-jump]').forEach((button) => button.addEventListener('click', (event) => { event.preventDefault(); navigate(button.dataset.jump); }));
window.addEventListener('hashchange', () => setView(viewFromHash()));
// Restore the view from the URL; the first refreshData() below loads its data.
setView(viewFromHash(), { load: false, scroll: false });
$$('[data-agent-filter]').forEach((button) => button.addEventListener('click', () => {
  state.filter = button.dataset.agentFilter;
  $$('[data-agent-filter]').forEach((item) => item.classList.toggle('selected', item === button));
  renderAgents();
}));
$('#service-search').addEventListener('input', renderServices);
$('#refresh-button').addEventListener('click', () => refreshData());
$('#tasks-content').addEventListener('click', (event) => {
  const button = event.target.closest('[data-toggle-bids]');
  if (button) toggleBids(button.dataset.toggleBids);
});
setupScrollReveals();
setupVoxelMosaic();
window.setInterval(refreshData, POLL_MS);
refreshData();

// The toy looks toward the pointer. Pupils move inside their sockets, while
// the head gets a small 3D turn toward it. Small directory mascots share the gaze.
const voxelFigure = $('.voxel-figure');
const voxelFace = $('.voxel-agent');
const pupils = $('#agent-pupils');
let gazeTargetX = 0, gazeTargetY = 0, gazeX = 0, gazeY = 0;
function aimMascots(clientX, clientY) {
  const box = voxelFigure?.getBoundingClientRect();
  const visibleFigure = box?.width && box.height;
  const faceX = visibleFigure ? box.left + box.width * 0.5 : window.innerWidth * 0.5;
  const faceY = visibleFigure ? box.top + box.height * 0.36 : window.innerHeight * 0.38;
  const rangeX = visibleFigure ? box.width * 0.56 : window.innerWidth * 0.65;
  const rangeY = visibleFigure ? box.height * 0.46 : window.innerHeight * 0.7;
  gazeTargetX = Math.max(-1, Math.min(1, (clientX - faceX) / rangeX));
  gazeTargetY = Math.max(-1, Math.min(1, (clientY - faceY) / rangeY));
}
if (window.matchMedia('(pointer:fine)').matches) {
  window.addEventListener('pointermove', (event) => aimMascots(event.clientX, event.clientY), { passive: true });
  window.addEventListener('pointerleave', () => { gazeTargetX = 0; gazeTargetY = 0; });
  function easeGaze() {
    gazeX += (gazeTargetX - gazeX) * 0.17;
    gazeY += (gazeTargetY - gazeY) * 0.17;
    if (pupils) pupils.style.transform = `translate(${(gazeX * 7).toFixed(2)}px, ${(gazeY * 5).toFixed(2)}px)`;
    if (voxelFace) {
      voxelFace.style.setProperty('--yaw', `${(gazeX * 6).toFixed(2)}deg`);
      voxelFace.style.setProperty('--pitch', `${(gazeY * -3).toFixed(2)}deg`);
    }
    $$('.mascot').forEach((mascot) => {
      mascot.style.setProperty('--gaze-x', `${(gazeX * 1.8).toFixed(2)}px`);
      mascot.style.setProperty('--gaze-y', `${(gazeY * 1.2).toFixed(2)}px`);
    });
    requestAnimationFrame(easeGaze);
  }
  requestAnimationFrame(easeGaze);
}

let toastTimer;
function showToast(message) {
  const toast = $('#toast'); toast.textContent = message; toast.classList.add('visible');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => toast.classList.remove('visible'), 2400);
}
window.addEventListener('online', () => { showToast('Connection restored. Syncing marketplace…'); refreshData(); });
