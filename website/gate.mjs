const $ = id => document.getElementById(id);
const text = (id, value) => { const node = $(id); if (node.textContent !== value) node.textContent = value; };
const msg = (key, value) => browser.i18n.getMessage(`gate${key}`, value === undefined ? undefined : String(value));
const language = msg('Language');
const root = document.documentElement;
root.lang = language;
root.dir = browser.i18n.getMessage('@@bidi_dir');
document.title = msg('PageTitle');
for (const node of document.querySelectorAll('[data-message]')) node.textContent = msg(node.dataset.message);
const time = seconds => {
  const n = Math.max(0, Math.ceil(seconds));
  const hours = Math.floor(n / 3600), minutes = Math.floor(n / 60) % 60, secs = String(n % 60).padStart(2,'0');
  return hours ? `${hours}:${String(minutes).padStart(2,'0')}:${secs}` : `${minutes}:${secs}`;
};
const dates = new Intl.DateTimeFormat(language,{weekday:'long',hour:'numeric',minute:'2-digit',second:'2-digit'});
const date = epoch => dates.format(epoch);
let busy = false, primaryAction = '', previousState = '', lastInfo, pendingAction;

function primary(action, label) {
  primaryAction = action;
  $('primary').hidden = !action;
  if (action) text('primary',label);
}

function render(info) {
  lastInfo = info;
  // This is an extension document. Treat saved CSS as CSS, not HTML, and
  // replace it when another policy takes over an existing gate.
  text('customStyle',info?.customStyle ?? '');
  const pageId = !info?.customStyle ? '' : info.state !== 'blocked' ? 'lbDelayingPage' :
    info.password ? 'lbPasswordPage' : 'lbBlockingPage';
  if (root.id !== pageId) root.id = pageId;
  if (!info) {
    text('title',msg('CheckingTitle'));
    text('reason',msg('CheckingReason'));
    text('close',msg('CloseTab'));
    primary('');
    return;
  }
  if (previousState !== info.state) text('notice','');
  previousState = info.state;
  if (info.notice) text('notice',msg(info.notice));
  const name = info.name || msg('Website');
  text('target',info.target ?? '');
  text('close',info.name && !info.name.startsWith('about:') ? msg('CloseNamed',name) : msg('CloseTab'));
  $('clock').hidden = true;
  $('password').hidden = !info.password;
  $('custom-message').hidden = !info.customMessage;
  text('custom-message',info.customMessage ?? '');
  $('keyword').hidden = !info.keyword;
  text('keyword',info.keyword ? msg('Keyword',info.keyword) : '');
  $('retry').hidden = !(info.reloadSeconds > 0 && info.state === 'blocked');
  if (!$('retry').hidden) text('retry',msg('Retry',Math.ceil(info.reloadSeconds)));
  switch (info.state) {
    case 'management':
      primary('');
      text('title',msg('ManagementTitle'));
      text('reason',info.nextTime == null ? msg('EditingLocked') : msg('EditingLockedUntil',date(info.nextTime)));
      text('hint',msg('ManagementHint'));
      break;
    case 'management-open':
      text('title',msg('EditingOpen'));
      text('reason',msg('ManagementOpenReason'));
      text('hint',msg('ManagementOpenHint'));
      primary('reopen',msg('ReopenPage'));
      break;
    case 'privileged-open':
      primary('');
      text('title',msg('PrivilegedOpenTitle'));
      text('reason',msg('PrivilegedOpenReason'));
      text('hint',msg('ManualReopenHint'));
      break;
    case 'file-open':
      primary('');
      text('title',msg('FileOpenTitle'));
      text('reason',msg('FileOpenReason'));
      text('hint',msg('ManualReopenHint'));
      break;
    case 'blocked':
      primary('');
      text('title',msg('BlockedTitle',name));
      text('reason',info.nextTime == null ? msg('BlockedUnknown') :
        msg(info.nextTimeIsLowerBound ? 'BlockedEarliest' : 'BlockedNext',date(info.nextTime)));
      text('hint',[info.bindings.length > 1 ? msg('BlockedOverlap') : '',
        info.filterMayDelayAccess ? msg('BlockedFilterCheck') : ''].filter(Boolean).join(' '));
      break;
    case 'click':
      text('title',msg(info.repeat ? 'BreakTitle' : 'EntryTitle',name));
      const gateNames = info.gateNames.join(' + ') || msg('EntryDelay');
      if (!info.waitReady) {
        text('reason',msg('WaitPreparing',gateNames));
        text('hint',msg(info.autoStart || info.startRequested
          ? info.requireFocus ? 'WaitAutoFocus' : 'WaitAutoReady' : 'WaitManualReady'));
        primary('');
      } else if (info.autoStart || info.startRequested) {
        text('reason',msg('WaitForFocus',gateNames));
        text('hint',msg('WaitingNoDebit'));
        primary('');
      } else {
        text('reason',msg('WaitForClick',gateNames));
        text('hint',`${msg('WaitNotStarted')} ${msg('WaitingNoDebit')}`);
        primary('start',msg('WaitStart',Math.ceil(info.waitSeconds)));
      }
      break;
    case 'waiting':
      primary('');
      text('title',msg('WaitingTitle',name));
      text('reason',info.waitReady ? info.gateNames.join(' + ') || msg('WaitRecheck') : msg('WaitPaused'));
      $('clock').hidden = false;
      text('clock',time(info.waitSeconds));
      const afterWait = msg(!info.autoContinue ? 'WaitManualContinue' :
        info.manualFirefoxGate || /^file:/i.test(info.target) ? 'WaitManualReopen' : 'WaitAutoContinue');
      text('hint',`${msg(info.requireFocus ? 'WaitFocused' : 'WaitUnfocused')} ${afterWait} ${msg('WaitNoDebit')}`);
      break;
    case 'continue':
      text('title',msg('WaitComplete'));
      text('reason',info.waitReady ? msg('ContinueNamed',name) : msg('ContinuePreparing'));
      text('hint',msg('ContinueRecheck'));
      primary(info.waitReady ? 'continue' : '',msg('Continue'));
      break;
    default:
      primary('');
      text('title',msg('AccessGranted'));
      text('reason',msg('Returning'));
      text('hint',msg('ReturnHint'));
  }
  $('blocks').hidden = !info.bindings.length && !info.filterBindings.length;
  text('blocks-title',msg(info.filterBindings.length ? 'Restrictions' : 'BlockReasons'));
  $('bindings').replaceChildren(...info.bindings.map(binding => {
    const li = document.createElement('li');
    const reason = binding.nextTime == null
      ? msg(binding.kind === 'block' ? 'AlwaysBlocked' : 'NoReset') : msg('Clears',date(binding.nextTime));
    li.textContent = `${binding.name} — ${reason}`;
    if (binding.filterFallback) li.append(` · ${msg('FilterFallback',binding.filterFallback)}`);
    if (binding.kind === 'budget' && info.budgets.some(b => b.id === binding.id && b.method === 'regen' && b.balance === 0 && b.nextTime == null)) {
      li.append(` · ${msg('EarnBack')}`);
    }
    return li;
  }), ...info.filterBindings.map(binding => {
    const li = document.createElement('li');
    const effect = binding.muted ? msg('FilterMute',binding.filter) : binding.filter;
    const availability = msg(info.filterCapabilityUnknown ? 'FilterUnknown' : 'FilterOnly');
    const end = binding.nextTime == null ? msg('FilterNoEnd') : msg('FilterUntil',date(binding.nextTime));
    li.textContent = `${binding.name} — ${effect} (${availability})${end}`;
    return li;
  }));
  $('balances').hidden = !info.budgets.length;
  $('budgets').replaceChildren(...info.budgets.map(budget => {
    const row = document.createElement('div'), name = document.createElement('dt'), balance = document.createElement('dd');
    name.textContent = budget.name + (budget.members.length > 1 ? ` · ${msg('BudgetShared')}` : '') +
      (budget.active ? '' : ` · ${msg('BudgetInactive')}`);
    const balanceKey = budget.method === 'rolling' && budget.balance === 0 && budget.nextTime === info.time ? 'BudgetReturning' : 'BudgetLeft';
    balance.textContent = `${msg(balanceKey,time(budget.balance * 60))} · ${msg('BudgetSpent',time(budget.spent * 60))}`;
    row.append(name,balance);
    return row;
  }));
}

async function request(action = 'status', password) {
  if (busy) {
    // A click concurrent with a status poll still reaches the background.
    if (action !== 'status') pendingAction = [action,password];
    return;
  }
  busy = true;
  if (action !== 'status') for (const button of document.querySelectorAll('button')) button.disabled = true;
  try {
    const info = await browser.runtime.sendMessage({type:'website-gate',action,gateURL:location.href,...(password === undefined ? {} : {password})});
    if (info || !lastInfo) render(info);
  } catch {
    text('notice',msg('CheckFailed'));
  } finally {
    busy = false;
    for (const button of document.querySelectorAll('button')) button.disabled = false;
    if (pendingAction) {
      const next = pendingAction;
      pendingAction = null;
      request(...next);
    }
  }
}
$('primary').addEventListener('click',() => { if (primaryAction) request(primaryAction); });
$('close').addEventListener('click',() => request('close'));
$('password').addEventListener('submit',event => {
  event.preventDefault();
  const field = $('password-input'), password = field.value;
  field.value = '';
  request('password',password);
});
render(null);
request();
setInterval(request,1000);
