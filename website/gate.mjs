import {date, msg, put, renderAllowances, time} from './allowances.mjs';

const $ = id => document.getElementById(id);
const text = (id, value) => put($(id),value);
const language = msg('Language');
const root = document.documentElement;
const targetLink = document.createElement('a');
targetLink.id = 'target';
targetLink.dir = 'ltr';
targetLink.style.color = 'inherit';
$('target').replaceWith(targetLink);
root.lang = language;
root.dir = browser.i18n.getMessage('@@bidi_dir');
document.title = msg('PageTitle');
for (const node of document.querySelectorAll('[data-message]')) node.textContent = msg(node.dataset.message);
let busy = false, primaryAction = '', previousState = '', lastInfo, pendingAction;

function primary(action, label) {
  primaryAction = action;
  $('primary').hidden = !label;
  $('primary').disabled = !action;
  if (label) text('primary',label);
}

function renderRestrictions(info) {
  const list = $('bindings');
  let count = 0;
  function add(value) {
    const item = list.children[count++] ?? list.appendChild(document.createElement('li'));
    put(item,value);
  }
  for (const binding of info.bindings) {
    // The recovery meter already names the limit and explains its release.
    if (binding.recovery && !binding.filterFallback) continue;
    const reason = binding.nextTime == null
      ? msg(binding.kind === 'block' ? 'AlwaysBlocked' : 'NoReset') : msg('Clears',date(binding.nextTime));
    add(`${binding.name} — ${reason}` + (binding.filterFallback ? ` · ${msg('FilterFallback',binding.filterFallback)}` : ''));
  }
  for (const binding of info.filterBindings) {
    const effect = binding.muted ? msg('FilterMute',binding.filter) : binding.filter;
    const availability = msg(info.filterCapabilityUnknown ? 'FilterUnknown' : 'FilterOnly');
    const end = binding.nextTime == null ? msg('FilterNoEnd') : msg('FilterUntil',date(binding.nextTime));
    add(`${binding.name} — ${effect} (${availability})${end}`);
  }
  while (list.childElementCount > count) list.lastElementChild.remove();
  $('blocks').hidden = !count;
  text('blocks-title',msg(info.filterBindings.length ? 'Restrictions' : 'BlockReasons'));

  $('balances').hidden = !info.budgets.length;
  renderAllowances($('budgets'),info.budgets,info.state === 'blocked' || info.recoveryGate,info.time);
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
    primary('');
    return;
  }
  if (previousState !== info.state || info.notice) {
    text('notice',info.notice ? msg(info.notice) : '');
    const invalid = info.notice === 'PasswordRejected';
    $('password-input').setAttribute('aria-invalid',invalid);
    $('password-input').closest('[data-slot=field]').toggleAttribute('data-invalid',invalid);
  }
  previousState = info.state;
  const name = info.name || msg('Website');
  const target = info.target ?? '';
  put(targetLink,target);
  targetLink.title = target;
  targetLink.toggleAttribute('data-manual',info.manualFirefoxGate || /^file:/i.test(target));
  if (!info.disableLink && /^https?:\/\//i.test(target)) {
    if (targetLink.getAttribute('href') !== target) targetLink.setAttribute('href',target);
  } else targetLink.removeAttribute('href');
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
    case 'blocked': {
      const recovering = info.bindings.some(binding => binding.recovery);
      const canCountDown = info.recoveryGate && info.nextTime > info.time && !info.nextTimeIsLowerBound &&
        !info.manualFirefoxGate && !/^file:/i.test(info.target);
      primary('',canCountDown ? msg('ContinueIn',time((info.nextTime - info.time) / 1000)) : '');
      text('title',msg('BlockedTitle',name));
      const reason = info.nextTime != null ?
        msg(info.nextTimeIsLowerBound ? 'BlockedEarliest' : 'BlockedNext',date(info.nextTime)) :
        recovering ? msg('BreakHere') : msg('BlockedUnknown');
      text('reason',reason);
      text('hint',[
        recovering && info.nextTime != null ? msg('BreakHere') : '',
        info.recoveryGate && !recovering ? msg('BlockedElsewhere') : info.bindings.length > 1 ? msg('BlockedOverlap') : '',
        info.filterMayDelayAccess ? msg('BlockedFilterCheck') : '',
      ].filter(Boolean).join(' '));
      break;
    }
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
        info.manualFirefoxGate || /^file:/i.test(info.target) ? 'WaitManualReopen' :
          info.recoveryGate ? 'WaitManualContinue' : 'WaitAutoContinue');
      text('hint',`${msg(info.requireFocus ? 'WaitFocused' : 'WaitUnfocused')} ${afterWait} ${msg(info.recoveryGate ? 'WaitingNoDebit' : 'WaitNoDebit')}`);
      break;
    case 'continue':
      text('title',info.recoveryGate ? msg('ReadyTitle',name) : msg('WaitComplete'));
      text('reason',!info.waitReady ? msg('ContinuePreparing') : info.recoveryGate ? msg('ReadyReason') : msg('ContinueNamed',name));
      text('hint',info.recoveryGate ? '' : msg('ContinueRecheck'));
      primary(info.waitReady ? 'continue' : '',info.recoveryGate ? msg('ContinueTo',name) : msg('Continue'));
      break;
    default:
      primary('');
      text('title',msg('AccessGranted'));
      text('reason',msg('Returning'));
      text('hint',msg('ReturnHint'));
  }
  renderRestrictions(info);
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
    if (action !== 'status') for (const button of document.querySelectorAll('button'))
      button.disabled = button.id === 'primary' && !primaryAction;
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
