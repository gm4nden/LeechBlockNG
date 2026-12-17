// Gate and toolbar use the same ledger values. In particular, elapsed time
// before a minimum is not yet spendable, and the recovery can hit a cap.
export const msg = (key, ...values) => browser.i18n.getMessage(`gate${key}`,values.map(String));
export const put = (node, value) => { if (node.textContent !== value) node.textContent = value; };
export const time = seconds => {
  const n = Math.max(0, Math.ceil(seconds));
  const hours = Math.floor(n / 3600), minutes = Math.floor(n / 60) % 60, secs = String(n % 60).padStart(2,'0');
  return hours ? `${hours}:${String(minutes).padStart(2,'0')}:${secs}` : `${minutes}:${secs}`;
};
const language = msg('Language');
const dates = new Intl.DateTimeFormat(language,{weekday:'long',hour:'numeric',minute:'2-digit',second:'2-digit'});
export const date = epoch => dates.format(epoch);
const minutes = new Intl.NumberFormat(language,{style:'unit',unit:'minute'});
const seconds = new Intl.NumberFormat(language,{style:'unit',unit:'second'});
const duration = value => value < 1 ? seconds.format(value * 60) : minutes.format(value);
const whole = seconds => Math.floor(seconds + 1e-8);

function append(parent, tag, slot) {
  const node = document.createElement(tag);
  if (slot) node.dataset.slot = slot;
  parent.append(node);
  return node;
}

// Keep the same progressbar in the accessibility tree across status polls.
function meter(body, index, kind, label, seconds, max, hint, earnedSeconds) {
  const summary = earnedSeconds != null;
  const value = whole(seconds);
  let row = body.children[index];
  if (!row || row.bar.dataset.progress !== kind || summary !== !!row.earned) {
    row?.remove();
    row = document.createElement('div');
    body.insertBefore(row,body.children[index] ?? null);
    row.dataset.slot = 'progress';
    row.label = append(row,'span','progress-label');
    row.value = append(row,'span','progress-value');
    if (summary) {
      row.className = 'recovery';
      row.earned = append(row,'span');
      row.earned.dataset.earned = '';
    }
    row.bar = append(row,'div','progress-track');
    row.bar.dataset.progress = kind;
    row.bar.setAttribute('role','progressbar');
    row.bar.setAttribute('aria-valuemin','0');
    row.indicator = append(row.bar,'div','progress-indicator');
    if (summary) {
      row.credit = append(row.bar,'div','progress-indicator');
      row.departure = append(row,'span','departure');
      row.maximum = append(row,'span','maximum');
    }
    row.hint = append(row,'p');
    row.hint.className = 'hint';
  }
  const range = msg('TimeRange',time(value),time(max));
  row.bar.setAttribute('aria-label',`${body.previousElementSibling.textContent}: ${label}`);
  row.bar.setAttribute('aria-valuemax',max);
  row.bar.setAttribute('aria-valuenow',value);
  row.bar.setAttribute('aria-valuetext',range);
  put(row.label,label);
  put(row.value,summary ? time(value) : range);
  // Subtract before rounding so fractional credits never move the departure marker.
  const departure = summary ? whole(seconds - earnedSeconds) : value;
  row.indicator.style.width = `${100 * departure / max}%`;
  if (summary) {
    const earned = whole(earnedSeconds);
    row.credit.style.width = `${100 * (value - departure) / max}%`;
    put(row.earned,msg('Earned',`\u2066+${time(earned)}\u2069`));
    put(row.departure,msg('Departure',time(departure)));
    put(row.maximum,msg('Maximum',time(max)));
  }
  put(row.hint,hint);
}

function renderBudget(row, budget, onBreak, now) {
  const {balance, capacity, recovery, method, nextTime, nextFullTime} = budget;
  const shared = budget.shared ?? budget.members.length > 1;
  const title = budget.name + (shared ? ` · ${msg('BudgetShared')}` : '') +
    (budget.active ? '' : ` · ${msg('BudgetInactive')}`);
  put(row.firstElementChild,title);
  const body = row.lastElementChild;
  const hints = [];
  let index = 0;
  if (recovery) {
    const {earning,minimumSeconds,elapsedSeconds,delayed,atMinimum,earn,away,awayBasis} = recovery;
    if (balance < capacity && onBreak) {
      if (!earning) {
        hints.push(msg(awayBasis === 'inactive' ? 'OtherUse' : 'OtherTabs'));
      } else {
        if (elapsedSeconds < minimumSeconds) {
          const hint = delayed ? msg('AfterMinimum') : msg('AtMinimum',duration(atMinimum));
          meter(body,index++,'break',msg('MinimumBreak'),elapsedSeconds,minimumSeconds,hint);
        }
        if (method === 'regen') hints.push(msg('RecoveryRate',duration(earn),duration(away)));
        if (nextFullTime != null) hints.push(msg('FullAt',date(nextFullTime)));
      }
    }
  } else {
    const returning = method === 'rolling' && balance === 0 && nextTime === now;
    hints.push(msg(returning ? 'BudgetReturning' : 'BudgetSpent',time((returning ? balance : budget.spent) * 60)));
    if (nextTime > now && balance < capacity) {
      hints.push(msg(method === 'fixed' || method === 'anchored' ? 'ResetAt' : 'StartsAt',date(nextTime)));
    }
  }
  // Fixed allowances can carry unused time into the next period.
  const maximum = Math.max(capacity + (budget.carry ?? 0),balance);
  meter(body,index++,'allowance',msg('Available'),balance * 60,Math.round(maximum * 60),hints.join(' '),
    onBreak && recovery?.earning ? recovery.earnedSeconds : undefined);
  while (body.childElementCount > index) body.lastElementChild.remove();
}

export function renderAllowances(list, budgets, onBreak, now) {
  budgets.forEach((budget,index) => {
    let row = list.children[index];
    if (!row) {
      row = append(list,'div');
      append(row,'dt');
      append(row,'dd');
    }
    renderBudget(row,budget,onBreak,now);
  });
  while (list.childElementCount > budgets.length) list.lastElementChild.remove();
}
