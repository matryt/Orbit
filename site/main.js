{
const get = document.getElementById('get');
const ua = navigator.userAgent;
const mobile = /Android|iPhone|iPad/.test(ua) || (/Mac/.test(ua) && navigator.maxTouchPoints > 1);
const os = mobile ? null : /Windows/.test(ua) ? 'win' : /Mac/.test(ua) ? 'mac' : /Linux/.test(ua) ? 'linux' : null;

if (os) {
  const card = document.querySelector(`[data-os=${os}]`);
  card.classList.add('mine');
  get.textContent = get.dataset[os];
  // On macOS the visitor must see the first launch command, so the button leads to it.
  if (os !== 'mac') get.href = card.querySelector('.button').href;
  document.getElementById('others').hidden = false;
}

for (const button of document.querySelectorAll('.cmd button')) {
  const label = button.textContent;
  const code = button.previousElementSibling;
  button.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(code.textContent);
      button.textContent = button.dataset.copied;
      setTimeout(() => { button.textContent = label; }, 1500);
    } catch { getSelection().selectAllChildren(code); }
  });
}

if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
  new IntersectionObserver(([entry]) => {
    if (entry.isIntersecting) entry.target.play().catch(() => {});
    else entry.target.pause();
  }, { threshold: .4 }).observe(document.getElementById('demo'));
}
}
