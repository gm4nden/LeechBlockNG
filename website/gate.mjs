const $ = id => document.getElementById(id);
const text = (id, value) => { const node = $(id); if (node.textContent !== value) node.textContent = value; };
const time = seconds => {
  const n = Math.max(0, Math.ceil(seconds));
  const hours = Math.floor(n / 3600), minutes = Math.floor(n / 60) % 60, secs = String(n % 60).padStart(2,'0');
  return hours ? `${hours}:${String(minutes).padStart(2,'0')}:${secs}` : `${minutes}:${secs}`;
};
const date = epoch => new Date(epoch).toLocaleString(undefined,{weekday:'long',hour:'numeric',minute:'2-digit',second:'2-digit'});
const duration = seconds => `${Math.ceil(seconds)}-second`;
let busy = false, primaryAction = '', previousState = '', lastInfo, pendingAction;

function primary(action, label) {
  primaryAction = action;
  $('primary').hidden = !action;
  if (action) text('primary',label);
}

function render(info) {
  lastInfo = info;
  if (!info) {
    text('title','Checking access…');
    text('reason','Waiting for the background extension to check this tab.');
    primary('');
    for (const id of ['custom-message','keyword','retry','password']) $(id).hidden = true;
    return;
  }
  if (previousState !== info.state) text('notice','');
  previousState = info.state;
  if (info.notice) text('notice',info.notice);
  text('target',info.target ?? '');
  text('close',info.name && !info.name.startsWith('about:') ? `Close ${info.name}` : 'Close tab');
  $('clock').hidden = true;
  $('password').hidden = !info.password;
  $('custom-message').hidden = !info.customMessage;
  text('custom-message',info.customMessage ?? '');
  $('keyword').hidden = !info.keyword;
  text('keyword',info.keyword ? `Matched keyword: ${info.keyword}` : '');
  $('retry').hidden = !(info.reloadSeconds > 0 && info.state === 'blocked');
  text('retry',`LeechBlock will retry this page in ${Math.ceil(info.reloadSeconds || 0)} seconds.`);
  switch (info.state) {
    case 'management':
      primary('');
      text('title','Firefox page protected');
      text('reason',info.nextTime == null ? 'Editing is locked.' : `Editing is locked until ${date(info.nextTime)}.`);
      text('hint','LeechBlock restricts selected management tabs using Firefox’s available tab controls. It cannot make itself uninstall-proof.');
      break;
    case 'management-open':
      text('title','Editing is open');
      text('reason','This management page is no longer protected.');
      text('hint','If Firefox does not allow LeechBlock to reopen a privileged page, type its address into the address bar yourself.');
      primary('reopen','Reopen Firefox page');
      break;
    case 'file-open':
      primary('');
      text('title','You can reopen this file');
      text('reason','Firefox does not let LeechBlock open a local file for you.');
      text('hint','Use Back if the file was the previous page, or paste the file address above into the address bar.');
      break;
    case 'blocked':
      primary('');
      text('title',`${info.name} is blocked`);
      text('reason',info.nextTime == null ? 'There is no known time when all current restrictions will clear.' : info.nextTimeIsLowerBound ? `Under current restrictions, access cannot return before ${date(info.nextTime)}. Overlapping restrictions may delay it further.` : `Next possible access: ${date(info.nextTime)}.`);
      text('hint',[info.bindings.length > 1 ? 'All access-blocking restrictions must clear before you can return.' : '',
        info.filterMayDelayAccess ? 'Firefox must still check whether the page supports filters. An unavailable filter may delay your return.' : ''].filter(Boolean).join(' '));
      break;
    case 'click':
      text('title',info.repeat ? `Time for a break from ${info.name}` : `Before entering ${info.name}`);
      if (!info.waitReady) {
        text('reason',`${info.gateNames.join(' + ') || 'Entry delay'}: waiting for matching tabs to finish loading and be gated.`);
        text('hint',info.autoStart || info.startRequested ? `The countdown will start automatically when the matching gates are ready${info.requireFocus ? ' and a matching gate tab is focused' : ''}.` : 'You can start the countdown once the matching gates are ready.');
        primary('');
      } else if (info.autoStart || info.startRequested) {
        text('reason',`${info.gateNames.join(' + ') || 'Entry delay'}: the countdown will start when a matching gate tab is focused.`);
        text('hint','Waiting here does not use your allowances.');
        primary('');
      } else {
        text('reason',`${info.gateNames.join(' + ') || 'Entry delay'}: waiting for your click.`);
        text('hint','The countdown has not started. Waiting here does not use your allowances.');
        primary('start',`Start ${duration(info.waitSeconds)} wait`);
      }
      break;
    case 'waiting':
      primary('');
      text('title',`Waiting for ${info.name}`);
      text('reason',info.waitReady ? info.gateNames.join(' + ') || 'Access will be checked when the wait finishes.' : 'Countdown paused until all matching tabs have been gated.');
      $('clock').hidden = false;
      text('clock',time(info.waitSeconds));
      const afterWait = !info.autoContinue ? 'You will be asked to Continue after the wait.'
        : /^file:/i.test(info.target) ? 'When the wait finishes, reopen the file yourself using Back or the address bar.'
        : 'Your page returns automatically when the wait finishes.';
      text('hint',`${info.requireFocus ? 'Keep a matching gate tab focused; switching away cancels this wait.' : 'The timer continues even when you switch away.'} ${afterWait} Your usage allowances are unchanged.`);
      break;
    case 'continue':
      text('title','Wait complete');
      text('reason',info.waitReady ? `Continue to ${info.name} when you are ready.` : 'Waiting for matching tabs to finish loading and be gated.');
      text('hint','All other restrictions will be checked again before returning to your page.');
      primary(info.waitReady ? 'continue' : '', 'Continue');
      break;
    default:
      primary('');
      text('title','Access granted');
      text('reason','Returning to your original page…');
      text('hint','If Firefox cannot return automatically, enter the original address in the address bar.');
  }
  $('blocks').hidden = !info.bindings.length && !info.filterBindings.length;
  text('blocks-title',info.filterBindings.length ? 'Current restrictions' : 'Why access is blocked');
  $('bindings').replaceChildren(...info.bindings.map(binding => {
    const li = document.createElement('li');
    li.textContent = binding.name + (binding.nextTime == null ? binding.kind === 'block' ? ' — blocked all day, every day' : ' — no known reset while here' : ` — clears ${date(binding.nextTime)}`);
    if (binding.filterFallback) li.append(` · ${binding.filterFallback} filter unavailable; access is blocked instead.`);
    if (binding.kind === 'budget' && info.budgets.some(b => b.id === binding.id && b.method === 'regen' && b.balance === 0 && b.nextTime == null)) {
      li.append(' · To earn time back, close this tab or go to a site outside this allowance.');
    }
    return li;
  }), ...info.filterBindings.map(binding => {
    const li = document.createElement('li');
    const effect = `${binding.filter}${binding.muted ? ' and mute' : ''}`;
    const availability = info.filterCapabilityUnknown ? 'filter effect, availability not yet confirmed' : 'filter effect only';
    li.textContent = `${binding.name} — ${effect} (${availability})${binding.nextTime == null ? ', no known end' : ` until ${date(binding.nextTime)}`}`;
    return li;
  }));
  $('balances').hidden = !info.budgets.length;
  $('budgets').replaceChildren(...info.budgets.map(budget => {
    const row = document.createElement('div'), name = document.createElement('dt'), balance = document.createElement('dd');
    name.textContent = budget.name + (budget.members.length > 1 ? ' · Shared' : '') + (budget.active ? '' : ' · Inactive now');
    balance.textContent = `${time(budget.balance * 60)} ${budget.method === 'rolling' && budget.balance === 0 && budget.nextTime === info.time ? 'banked · time returning now' : 'left'} · ${time(budget.spent * 60)} spent`;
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
    text('notice','LeechBlock could not check this tab. Trying again…');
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
request();
setInterval(request,1000);
