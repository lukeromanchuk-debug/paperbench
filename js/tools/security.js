// Protect (AES-256 password) and Unlock.
import { h, L, openPdf, saveDoc, baseName, readBytes } from '../core.js';
import { field, checkbox } from '../ui.js';
import { PDF } from './organize.js';

const protect = {
  id: 'protect', cat: 'security', icon: 'lock', name: 'Protect PDF', blurb: 'Add a password and choose what others may do.',
  accept: PDF, keywords: 'password encrypt lock secure aes',
  async setup(ctx) {
    const f = ctx.files[0];
    const pw = h('input', { type: 'password', class: 'input', autocomplete: 'new-password', 'aria-label': 'Password' });
    const pw2 = h('input', { type: 'password', class: 'input', autocomplete: 'new-password', 'aria-label': 'Repeat password' });
    const show = checkbox('Show password', false, v => { pw.type = pw2.type = v ? 'text' : 'password'; });
    const perms = { printing: true, copying: true, modifying: false, annotating: true, fillingForms: true };
    const check = () => {
      if (!pw.value) return ctx.setReady(false, 'Choose a password.');
      if (pw.value !== pw2.value) return ctx.setReady(false, 'The passwords do not match yet.');
      ctx.setReady(true);
    };
    pw.addEventListener('input', check); pw2.addEventListener('input', check);
    ctx.main.append(h('div', { class: 'panel' },
      h('h3', {}, f.name),
      field('Password to open the file', pw),
      field('Repeat password', pw2),
      show,
      h('p', { class: 'muted' }, 'Uses AES-256 encryption. There is no way to recover a forgotten password, so keep it somewhere safe.')));
    ctx.side.append(h('p', { class: 'field-label' }, 'People who open the file may:'),
      checkbox('Print', perms.printing, v => (perms.printing = v)),
      checkbox('Copy text and images', perms.copying, v => (perms.copying = v)),
      checkbox('Edit the content', perms.modifying, v => (perms.modifying = v)),
      checkbox('Add comments', perms.annotating, v => (perms.annotating = v)),
      checkbox('Fill in forms', perms.fillingForms, v => (perms.fillingForms = v)),
      h('p', { class: 'muted' }, 'Restrictions are honoured by standard PDF readers.'));
    check();
    ctx.action(async () => {
      const doc = await openPdf(f);
      if (!doc) return null;
      // A random owner password keeps the restrictions in force even for the person who knows the open password.
      const owner = Array.from(crypto.getRandomValues(new Uint8Array(18)), b => b.toString(16).padStart(2, '0')).join('');
      doc.encrypt({
        userPassword: pw.value, ownerPassword: owner,
        permissions: { ...perms, printing: perms.printing ? 'highResolution' : false, contentAccessibility: true, documentAssembly: perms.modifying },
      });
      const blob = new Blob([await doc.save({ useObjectStreams: false })], { type: 'application/pdf' });
      return { files: [{ name: baseName(f.name) + '-protected.pdf', blob }], note: 'Anyone opening this file will need the password.' };
    }, 'Protect PDF');
  },
};

const unlock = {
  id: 'unlock', cat: 'security', icon: 'unlock', name: 'Unlock PDF', blurb: 'Remove a password and restrictions from a PDF you can open.',
  accept: PDF, keywords: 'remove password decrypt unprotect restrictions',
  async setup(ctx) {
    const f = ctx.files[0];
    const bytes = await readBytes(f);
    let encrypted = false;
    try { await L.PDFDocument.load(bytes, { updateMetadata: false }); } catch (e) { encrypted = /encrypted/i.test(e.message); }
    ctx.main.append(h('div', { class: 'panel' }, h('h3', {}, f.name),
      h('p', {}, encrypted ? 'This file is protected. You will be asked for its password if it needs one.' : 'This file has no password or restrictions. There is nothing to unlock.')));
    ctx.side.append(h('p', { class: 'muted' }, 'Only unlock files that you own or have permission to change.'));
    ctx.setReady(encrypted, 'Nothing to unlock.');
    ctx.action(async () => {
      const doc = await openPdf(f);
      if (!doc) return null;
      return [{ name: baseName(f.name) + '-unlocked.pdf', blob: await saveDoc(doc) }];
    }, 'Unlock PDF');
  },
};

export const tools = [protect, unlock];
