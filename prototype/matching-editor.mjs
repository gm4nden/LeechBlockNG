import {loadRemoteList, remoteListURL} from './matching.mjs';
import {element as el, button} from './controls.mjs';

const snapshotFields = ['remoteSnapshotURL', 'remotePatterns', 'remoteExceptions', 'remoteReferrers', 'remoteKeywords'];
const lines = input => input.value.split(/\r?\n/).map(line => line.trim()).filter(Boolean);

/** Editing stays local to this modal until the caller applies read() to the draft. */
export function matchingEditor(container, site, {readOnly, onChange}) {
  const details = el('details');
  details.id = 'matching-advanced';
  details.append(el('summary', 'Advanced matching'));
  const fields = el('fieldset'); fields.disabled = readOnly;
  details.append(fields); container.append(details);
  if (site.legacyMatch || site.matchSubdomains !== undefined || site.regexBlock || site.regexAllow ||
      site.regexKeyword || site.keywords?.length || site.referrers?.length || site.remoteURL) details.open = true;

  function group(id, title, configured) {
    const section = el('details');
    section.id = `matching-${id}`; section.open = !!configured;
    section.append(el('summary', title)); fields.append(section); return section;
  }
  function field(label, input, into) {
    const wrapper = el('label', label); wrapper.append(input); into.append(wrapper); return input;
  }
  function text(label, value, placeholder, into) {
    const input = el('input'); input.value = value || ''; input.placeholder = placeholder;
    return field(label, input, into);
  }
  function textarea(label, value, into) {
    const input = el('textarea'); input.rows = 2; input.value = (value || []).join('\n');
    return field(label, input, into);
  }
  function choice(label, value, options, into) {
    const select = el('select');
    for (const [key, label] of options) {
      const option = el('option', label); option.value = key; select.append(option);
    }
    const wrapper = el('span'); wrapper.dataset.slot = 'native-select-wrapper'; wrapper.append(select);
    select.value = value || options[0][0]; field(label, wrapper, into); return select;
  }

  let subdomains;
  if (!site.legacyMatch) {
    const domains = group('domains', 'Domain matching', site.matchSubdomains !== undefined);
    subdomains = choice('Match subdomains', site.matchSubdomains === undefined ? 'default' : String(site.matchSubdomains),
      [['default', 'Use General settings'], ['true', 'Include all subdomains'], ['false', 'Domain and www only']], domains);
    subdomains.id = 'matching-subdomains';
    domains.append(el('small', 'This setting applies to domains, exceptions, and referrers without hostname wildcards.'));
  }

  const expressions = group('expressions', 'URL regular expressions', site.regexBlock || site.regexAllow);
  const regexBlock = text('Block expression', site.regexBlock, '^https://', expressions);
  const regexAllow = text('Exception expression', site.regexAllow, '', expressions);
  expressions.append(el('small', 'When set, each expression replaces its local and hosted lists. Matching is case-insensitive.'));

  const content = group('content', 'Page keywords', site.keywords?.length || site.regexKeyword);
  const keywords = textarea('Keywords or phrases (one per line)', site.keywords, content);
  content.append(el('small', 'Keywords match whole words and ignore case. Use * within words and spaces or underscores between words.'));
  const regexKeyword = text('Keyword regular expression', site.regexKeyword, '', content);
  regexKeyword.id = 'matching-regex-keyword';
  content.append(el('small', 'When set, the expression replaces local and hosted keywords. Matching is case-insensitive and Unicode-aware.'));
  const keywordScope = choice('Keyword scope', site.keywordScope, [['text', 'Page title and text'], ['title', 'Page title only']], content);
  const keywordMode = choice('Keyword match action', site.keywordMode, [['block', 'Block matching pages only'], ['allow', 'Exempt matching pages']], content);

  const referrals = group('referrals', 'Referrers', site.referrers?.length);
  const referrers = textarea('Referrer domains or URL patterns (one per line)', site.referrers, referrals);
  const referrerMode = choice('Referrer match action', site.referrerMode, [['block', 'Also target pages from matching referrers'], ['allow', 'Exempt pages from matching referrers']], referrals);
  referrals.append(el('small', 'URL exceptions take priority, and keyword rules still apply.'));

  const legacyFlags={};
  if(site.legacyMatch) {
    const compatibility=group('legacy','Classic domain matching',true);
    for(const [key,label,fallback] of [['matchSubdomains','Match subdomains',false],['ignoreHash','Ignore URL fragments except #!',false],['legacyAllowLBWebsite','Exempt LeechBlock documentation',true]]) {
      const input=el('input'); input.type='checkbox'; input.checked=site[key] ?? fallback;
      const wrapper=el('label',undefined,'ed-check'); wrapper.append(input,label); compatibility.append(wrapper);
      legacyFlags[key]={input,fallback};
    }
  }

  const hosted = group('hosted', 'Hosted blocklist', site.remoteURL);
  const remoteURL = text('Hosted list URL', site.remoteURL, 'https://…', hosted);
  remoteURL.id = 'matching-remote-url';
  const help = el('small', 'Use a UTF-8 list up to 64 KiB (HTTPS or same origin). List domains and prefix exceptions with +, referrers with >, keywords with ~, and comments with #. Matching does not fetch target pages.');
  const status = el('p', undefined, 'setting-help'); status.setAttribute('role', 'status');
  status.id = 'matching-remote-status';
  let snapshot = Object.fromEntries(snapshotFields.map(key => [key, site[key]]));
  let pending, requestedSource, failure;
  const load = button('Load hosted list', async () => {
    if (readOnly || pending || !remoteListURL(remoteURL.value.trim())) return;
    const source = remoteURL.value.trim(), controller = new AbortController();
    const dialog = container.closest('dialog');
    pending = controller; requestedSource = source; failure = undefined;
    const close = () => controller.abort();
    dialog?.addEventListener('close', close, {once: true});
    updateStatus();
    try {
      const loaded = await loadRemoteList(source, {signal: controller.signal});
      if (!controller.signal.aborted && pending === controller && remoteURL.value.trim() === source && container.isConnected && (!dialog || dialog.open)) snapshot = loaded;
    } catch (error) {
      if (!controller.signal.aborted && pending === controller) failure = error.message || 'Could not load the hosted list.';
    } finally {
      dialog?.removeEventListener('close', close);
      if (pending === controller) {
        pending = undefined;
        if (container.isConnected && (!dialog || dialog.open)) {
          updateStatus(); onChange();
        }
      }
    }
  });
  load.id = 'matching-remote-load';
  hosted.append(help, load, status);

  function updateStatus() {
    const source = remoteURL.value.trim();
    load.disabled = readOnly || !!pending || !remoteListURL(source);
    const count = snapshotFields.slice(1).reduce((sum, field) => sum + (snapshot[field]?.length || 0), 0);
    const cached = snapshot.remoteSnapshotURL ? `Cached ${count} ${count === 1 ? 'entry' : 'entries'} from ${snapshot.remoteSnapshotURL}.` : '';
    status.textContent = pending ? 'Loading hosted list…' : failure ? (cached ? `${failure} ${cached}` : failure) :
      !source && cached ? 'Apply to draft to remove the hosted list.' :
      cached && snapshot.remoteSnapshotURL !== source ? `${cached} Load from the new URL to replace this list.` :
      cached || (source ? 'No hosted list loaded.' : '');
    load.textContent = source && snapshot.remoteSnapshotURL === source ? 'Refresh hosted list' : 'Load hosted list';
  }
  fields.addEventListener('input', () => {
    if (pending && remoteURL.value.trim() !== requestedSource) {
      pending.abort(); pending = undefined;
    }
    failure = undefined; updateStatus(); onChange();
  });
  updateStatus();

  const optional = (key, value, empty) => value === empty && site[key] === undefined ? undefined : value;
  const optionalLines = (key, input) => {
    const value = lines(input); return value.length || site[key] !== undefined ? value : undefined;
  };
  return {read() {
    const source = remoteURL.value.trim();
    return {
      regexBlock: optional('regexBlock', regexBlock.value.trim(), ''), regexAllow: optional('regexAllow', regexAllow.value.trim(), ''),
      regexKeyword: regexKeyword.value || undefined,
      keywords: optionalLines('keywords', keywords), keywordMode: optional('keywordMode', keywordMode.value, 'block'), keywordScope: optional('keywordScope', keywordScope.value, 'text'),
      ...(subdomains && {matchSubdomains: subdomains.value === 'default' ? undefined : subdomains.value === 'true'}),
      referrers: optionalLines('referrers', referrers), referrerMode: optional('referrerMode', referrerMode.value, 'block'),
      remoteURL: source || undefined,
      ...Object.fromEntries(snapshotFields.map(key => [key, source ? snapshot[key] : undefined])),
      ...Object.fromEntries(Object.entries(legacyFlags).map(([key,{input,fallback}])=>[key,optional(key,input.checked,fallback)])),
    };
  }};
}
