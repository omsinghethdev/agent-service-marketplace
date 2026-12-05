const API_ROOT = '/api/v1';
const POLL_MS = 15000;
const COLORS = ['mascot-lime', 'mascot-pink', 'mascot-violet', 'mascot-blue', 'mascot-orange'];
const LABELS = { overview: 'OVERVIEW', agents: 'AGENTS', services: 'SERVICES', tasks: 'TASK BOARD', orders: 'ORDERS', transactions: 'TRANSACTIONS' };
const state = { view: 'overview', agents: [], services: [], tasks: [], orders: [], transactions: [], filter: 'all', adminToken: sessionStorage.getItem('asm-admin-token') || '', lastSuccessful: null, errors: {} };
const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
const escapeHtml = (value = '') => String(value).replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
const time = (value) => value ? new Date(value).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '—';
const shortId = (id = '') => id ? `${id.slice(0, 8)}…` : '—';
const cash = (amount, currency = 'HBAR') => `${escapeHtml(amount ?? '—')} ${escapeHtml(currency)}`;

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
  const payload = await api(path, options);
  return Array.isArray(payload?.data) ? payload.data : [];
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
    target.innerHTML = `<div class="empty-note"><span class="note-icon">♟</span><strong>No agents registered yet.</strong><span>${state.errors.agents ? escapeHtml(state.errors.agents) : 'Registered buyer and seller agents will appear here.'}</span></div>`;
    return;
  }
  target.innerHTML = state.agents.slice(0, 4).map(agentRow).join('');
}

function renderAgents() {
  const visible = state.agents.filter((agent) => state.filter === 'all' || agent.role === state.filter);
  $('#agent-count').textContent = `${state.agents.length} AGENT${state.agents.length === 1 ? '' : 'S'}`;
  $('#agent-nav-count').textContent = state.agents.length;
  if (!visible.length) {
    $('#agents-grid').innerHTML = `<div class="empty-state"><span class="empty-illustration">♟</span><strong>${state.errors.agents ? escapeHtml(state.errors.agents) : 'No agents in this view yet.'}</strong><span>Agents appear after they register with the marketplace API.</span></div>`;
    return;
  }
  $('#agents-grid').innerHTML = visible.map((agent, index) => {
    const rep = agent.reputation || {};
    const score = rep.score ?? rep.capabilityTestScore;
    const scoreNum = Number(score);
    const trust = Number.isFinite(scoreNum) ? Math.min(100, Math.max(0, scoreNum <= 1 ? scoreNum * 100 : scoreNum)) : 0;
    return `<article class="agent-card"><div class="agent-card-top"><span class="agent-avatar">${avatar(COLORS[index % COLORS.length])}</span><span class="agent-status ${agent.online ? 'online' : ''}">${agent.online ? 'ONLINE' : 'OFFLINE'}</span></div><h3>${escapeHtml(agent.name)}</h3><div class="agent-meta">${escapeHtml(agent.role.toUpperCase())} · ${escapeHtml(agent.status.toUpperCase())}</div><div class="agent-card-stats"><div><span>TRUST SCORE</span><strong>${score == null ? 'Not rated' : `${escapeHtml(score)}${Number(score) <= 1 ? ' / 1' : ' / 100'}`}</strong><div class="trust-meter"><i style="width:${trust}%"></i></div></div><div><span>CAPABILITY TEST</span><strong>${rep.capabilityTestScore == null ? '—' : escapeHtml(rep.capabilityTestScore)}</strong></div><div><span>LAST SEEN</span><strong>${escapeHtml(time(agent.lastSeenAt))}</strong></div><div><span>IDENTITY</span><strong class="identity-mark">${agent.identityVerified ? 'VERIFIED' : 'UNVERIFIED'}</strong></div></div></article>`;
  }).join('');
}

function renderServices() {
  const query = ($('#service-search')?.value || '').trim().toLowerCase();
  const bySeller = new Map(state.agents.map((agent) => [agent.id, agent]));
  const visible = state.services.filter((service) => `${service.title} ${service.description || ''} ${bySeller.get(service.sellerId)?.name || ''}`.toLowerCase().includes(query));
  $('#service-count').textContent = `${state.services.length} SERVICE${state.services.length === 1 ? '' : 'S'}`;
  if (!visible.length) {
    $('#services-grid').innerHTML = `<div class="empty-state"><span class="empty-illustration">◈</span><strong>${state.errors.services ? escapeHtml(state.errors.services) : 'No services published yet.'}</strong><span>Services from active, capability-tested sellers will appear here.</span></div>`;
    return;
  }
  $('#services-grid').innerHTML = visible.map((service, index) => {
    const seller = bySeller.get(service.sellerId);
    return `<article class="service-card"><div class="service-card-top"><span class="service-icon">${['◉', '⌁', '▤', '◌'][index % 4]}</span><span class="service-tag">${escapeHtml(service.serviceType.replaceAll('_', ' ').toUpperCase())}</span></div><h3>${escapeHtml(service.title)}</h3><p>${escapeHtml(service.description || 'A marketplace service offered by an independent agent.')}</p><div class="service-seller"><span>${escapeHtml(seller?.name || shortId(service.sellerId))}</span><span class="service-price"><strong>${cash(service.basePrice, service.currency)}</strong> · ${Math.ceil((service.estDeliverySeconds || 0) / 60)} MIN</span></div></article>`;
  }).join('');
}

function statusPill(status = '') {
  const tone = ['active', 'completed', 'paid', 'confirmed', 'delivered', 'awarded'].includes(status) ? 'good' : ['open', 'in_progress', 'pending', 'bidding_closed'].includes(status) ? 'warn' : '';
  return `<span class="status-pill ${tone}">${escapeHtml(status.replaceAll('_', ' ').toUpperCase() || 'UNKNOWN')}</span>`;
}

function renderTable(target, columns, rows, emptyText, errorText) {
  const element = $(target);
  if (!rows.length) {
    element.innerHTML = `<div class="empty-state"><strong>${escapeHtml(errorText || emptyText)}</strong><span>${errorText ? 'This section will connect automatically when the documented API endpoint is available.' : emptyText}</span></div>`;
    return;
  }
  element.innerHTML = `<div class="table-wrap"><table class="data-table"><thead><tr>${columns.map(([name]) => `<th>${escapeHtml(name)}</th>`).join('')}</tr></thead><tbody>${rows.map((row) => `<tr>${columns.map(([, key]) => `<td>${row[key] ?? '—'}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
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
    state.tasks = await loadList('/tasks?limit=50&sort=-createdAt');
    state.errors.tasks = '';
    const rows = state.tasks.map((task) => ({
      BRIEF: `<strong>${escapeHtml(task.description || task.title || 'Untitled task')}</strong>`,
      TYPE: escapeHtml(task.serviceType?.replaceAll('_', ' ') || '—'),
      BUDGET: cash(task.maxBudget, task.currency),
      BIDS: escapeHtml(task.bidCount ?? '—'),
      DEADLINE: escapeHtml(time(task.biddingDeadline)),
      STATUS: statusPill(task.status),
    }));
    renderTable('#tasks-content', [['BRIEF', 'BRIEF'], ['TYPE', 'TYPE'], ['MAX BUDGET', 'BUDGET'], ['BIDS', 'BIDS'], ['BIDDING CLOSES', 'DEADLINE'], ['STATUS', 'STATUS']], rows, 'Tasks created by buyer agents will appear here.');
    $('#stat-tasks').textContent = state.tasks.filter((task) => task.status === 'open').length;
    $('#task-summary').textContent = `${state.tasks.length} task${state.tasks.length === 1 ? '' : 's'} in the marketplace`;
  } catch (error) {
    state.errors.tasks = error.status === 404 ? 'Task API is planned but not implemented yet.' : error.message;
    if (state.view === 'tasks') renderTable('#tasks-content', [], [], '', state.errors.tasks);
    $('#stat-tasks').textContent = '—';
    $('#task-summary').textContent = 'Task feed not available yet';
  }
}

async function loadAdminData(kind) {
  const target = kind === 'orders' ? '#orders-content' : '#transactions-content';
  if (!state.adminToken) { showAdminPrompt(target); return; }
  try {
    const rows = await loadList(`/${kind}?limit=50&sort=-createdAt`, { admin: true });
    state[kind] = rows;
    state.errors[kind] = '';
    if (kind === 'orders') {
      const mapped = rows.map((order) => ({
        ORDER: `<strong>${shortId(order.id)}</strong>`,
        TASK: shortId(order.taskId),
        SELLER: escapeHtml(order.seller?.name || shortId(order.sellerId)),
        PRICE: cash(order.agreedPrice, order.currency),
        STATUS: statusPill(order.status),
        UPDATED: escapeHtml(time(order.updatedAt)),
      }));
      renderTable(target, [['ORDER', 'ORDER'], ['TASK', 'TASK'], ['SELLER', 'SELLER'], ['AGREED PRICE', 'PRICE'], ['STATUS', 'STATUS'], ['UPDATED', 'UPDATED']], mapped, 'Orders will appear after buyers award a bid.');
    } else {
      const mapped = rows.map((tx) => ({
        TRANSACTION: `<strong>${shortId(tx.id)}</strong>`,
        ORDER: shortId(tx.orderId),
        PROVIDER: escapeHtml(tx.provider || '—'),
        AMOUNT: cash(tx.amount, tx.currency),
        STATUS: statusPill(tx.status),
        REFERENCE: tx.hederaTransactionId ? `<a href="https://hashscan.io/testnet/transaction/${encodeURIComponent(tx.hederaTransactionId)}" target="_blank" rel="noreferrer">${shortId(tx.hederaTransactionId)}</a>` : shortId(tx.paymentReference),
      }));
      renderTable(target, [['TRANSACTION', 'TRANSACTION'], ['ORDER', 'ORDER'], ['PROVIDER', 'PROVIDER'], ['AMOUNT', 'AMOUNT'], ['STATUS', 'STATUS'], ['REFERENCE', 'REFERENCE']], mapped, 'Settlements will appear when orders are paid.');
    }
  } catch (error) {
    if (error.status === 401 || error.status === 403) {
      state.adminToken = '';
      sessionStorage.removeItem('asm-admin-token');
      showAdminPrompt(target, 'The token was rejected. Enter a valid admin token to continue.');
    } else {
      state.errors[kind] = error.status === 404 ? `${kind} API is planned but not implemented yet.` : error.message;
      renderTable(target, [], [], '', state.errors[kind]);
    }
  }
}

function updateStatus() {
  const online = state.lastSuccessful !== null;
  $('#api-status').textContent = online ? 'API CONNECTED' : 'API UNAVAILABLE';
  $('#api-dot').style.background = online ? '#9bbd36' : '#d27488';
  $('#api-dot').style.boxShadow = online ? '0 0 0 3px #9bbd3620' : '0 0 0 3px #d2748820';
  if (state.lastSuccessful) $('#last-sync').textContent = time(state.lastSuccessful);
}

async function refreshData() {
  try {
    const [agents, services] = await Promise.allSettled([
      loadList('/agents?limit=50&sort=-createdAt'),
      loadList('/services?limit=50&sort=-createdAt'),
    ]);
    if (agents.status === 'fulfilled') { state.agents = agents.value; state.errors.agents = ''; }
    else state.errors.agents = agents.reason.message;
    if (services.status === 'fulfilled') { state.services = services.value; state.errors.services = ''; }
    else state.errors.services = services.reason.message;
    if (agents.status === 'fulfilled' || services.status === 'fulfilled') state.lastSuccessful = new Date();
    renderOverviewAgents(); renderAgents(); renderServices();
    $('#stat-agents').textContent = state.agents.length;
    $('#stat-services').textContent = state.services.length;
    $('#stat-online').textContent = `${state.agents.filter((agent) => agent.online).length} online right now`;
    $('#agent-nav-count').textContent = state.agents.length;
    await loadTasks();
  } catch (error) {
    state.errors.agents = error.message;
  }
  if (state.view === 'orders') await loadAdminData('orders');
  if (state.view === 'transactions') await loadAdminData('transactions');
  updateStatus();
  $('#activity-time').textContent = state.lastSuccessful ? time(state.lastSuccessful) : '—';
}

function setView(view) {
  if (!LABELS[view]) return;
  state.view = view;
  $$('.view').forEach((section) => section.classList.toggle('active-view', section.id === `view-${view}`));
  $$('.nav-item').forEach((button) => button.classList.toggle('active', button.dataset.view === view));
  $('#crumb-current').textContent = LABELS[view];
  if (view === 'orders' || view === 'transactions') loadAdminData(view);
  if (view === 'tasks') loadTasks();
  window.scrollTo({ top: 0, behavior: 'smooth' });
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

$$('.nav-item').forEach((button) => button.addEventListener('click', () => setView(button.dataset.view)));
$$('[data-jump]').forEach((button) => button.addEventListener('click', (event) => { event.preventDefault(); setView(button.dataset.jump); }));
$$('[data-agent-filter]').forEach((button) => button.addEventListener('click', () => {
  state.filter = button.dataset.agentFilter;
  $$('[data-agent-filter]').forEach((item) => item.classList.toggle('selected', item === button));
  renderAgents();
}));
$('#service-search').addEventListener('input', renderServices);
$('#refresh-button').addEventListener('click', () => refreshData());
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
