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
  if (site.legacyMatch || site.regexBlock || site.regexAllow || site.keywords?.length || site.referrers?.length || site.remoteURL) details.open = true;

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

  const expressions = group('expressions', 'URL regular expressions', site.regexBlock || site.regexAllow);
  const regexBlock = text('Block matching URLs', site.regexBlock, '^https://', expressions);
  const regexAllow = text('Allow matching URLs', site.regexAllow, '', expressions);
  expressions.append(el('small', 'Expressions ignore case. Each replaces the corresponding list of domains or exceptions.'));

  const content = group('content', 'Page keywords', site.keywords?.length);
  const keywords = textarea('Keywords or phrases (one per line)', site.keywords, content);
  const keywordScope = choice('Look in', site.keywordScope, [['text', 'Page title and text'], ['title', 'Page title only']], content);
  const keywordMode = choice('When a keyword matches', site.keywordMode, [['block', 'Block only matching pages'], ['allow', 'Allow matching pages']], content);
  content.append(el('small', 'Keywords match whole words, ignore case and support * within words. Underscores and spaces separate words in a phrase.'));

  const referrals = group('referrals', 'Referring websites', site.referrers?.length);
  const referrers = textarea('Referrer domains or URL patterns (one per line)', site.referrers, referrals);
  const referrerMode = choice('When a referrer matches', site.referrerMode, [['block', 'Also target pages from these referrers'], ['allow', 'Allow pages from these referrers']], referrals);
  referrals.append(el('small', 'A referrer is the previous page address. URL exceptions take priority. Keywords still apply to targeted pages.'));

  const legacyFlags={};
  if(site.legacyMatch) {
    const compatibility=group('legacy','Original domain matching',true);
    for(const [key,label,fallback] of [['matchSubdomains','Match subdomains',false],['ignoreHash','Ignore URL fragment (#...)',false],['legacyAllowLBWebsite','Keep LeechBlock documentation exempt',true]]) {
      const input=el('input'); input.type='checkbox'; input.checked=site[key] ?? fallback;
      const wrapper=el('label',undefined,'ed-check'); wrapper.append(input,label); compatibility.append(wrapper);
      legacyFlags[key]={input,fallback};
    }
    compatibility.append(el('small','This website uses the original LeechBlock matching rules. Advanced block sets can be edited in Classic advanced settings and use the same enforcement engine.'));
  }

  const hosted = group('hosted', 'Hosted blocklist', site.remoteURL);
  const remoteURL = text('Hosted list URL', site.remoteURL, 'https://…', hosted);
  remoteURL.id = 'matching-remote-url';
  const help = el('small', 'Load a UTF-8 text list explicitly (HTTPS or same origin, at most 64 KiB). Use domains, +exceptions, >referrers, ~keywords and # comments. No website pages are loaded for matching.');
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
      if (!controller.signal.aborted && pending === controller) failure = error.message || 'Unable to load hosted list.';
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
    const cached = snapshot.remoteSnapshotURL ? `Cached ${count} entries from ${snapshot.remoteSnapshotURL}.` : 'No hosted list loaded.';
    status.textContent = pending ? 'Loading hosted list…' : failure ? `${failure} ${cached}` :
      !source && snapshot.remoteSnapshotURL ? 'Clear the URL to remove the hosted list when applying to the draft.' :
      snapshot.remoteSnapshotURL && snapshot.remoteSnapshotURL !== source ? `${cached} Load the new URL to replace it.` : cached;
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
      keywords: optionalLines('keywords', keywords), keywordMode: optional('keywordMode', keywordMode.value, 'block'), keywordScope: optional('keywordScope', keywordScope.value, 'text'),
      referrers: optionalLines('referrers', referrers), referrerMode: optional('referrerMode', referrerMode.value, 'block'),
      remoteURL: source || undefined,
      ...Object.fromEntries(snapshotFields.map(key => [key, source ? snapshot[key] : undefined])),
      ...Object.fromEntries(Object.entries(legacyFlags).map(([key,{input,fallback}])=>[key,optional(key,input.checked,fallback)])),
    };
  }};
}
