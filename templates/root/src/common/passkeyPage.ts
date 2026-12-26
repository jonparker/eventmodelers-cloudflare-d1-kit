// The sign-in page at GET /api/auth. It uses the browser's own WebAuthn JSON methods, so it needs no library.
// A project's front end can replace it by making the same calls.
export const passkeyPage = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Sign in</title>
    <style>
      body { font-family: sans-serif; max-width: 24rem; margin: 3rem auto; padding: 0 1rem; }
      input, button { display: block; width: 100%; box-sizing: border-box; margin: 0.5rem 0; padding: 0.6rem; font: inherit; }
      ul { list-style: none; padding: 0; }
      h1 { overflow-wrap: anywhere; }
      [hidden] { display: none; }
    </style>
  </head>
  <body>
    <section id="signed-out" hidden>
      <h1>Sign in</h1>
      <button id="login">Sign in with a passkey</button>
      <h2>New here, or lost your passkey?</h2>
      <form id="send">
        <label>Email <input name="email" type="email" maxlength="254" autocomplete="email" required /></label>
        <button>Email me a code</button>
      </form>
      <form id="verify" hidden>
        <label>Code <input name="code" inputmode="numeric" autocomplete="one-time-code" required /></label>
        <button>Continue</button>
      </form>
    </section>
    <section id="signed-in" hidden>
      <h1>Signed in as <span id="email"></span></h1>
      <p><a href="/api-docs">API docs</a></p>
      <h2>Passkeys</h2>
      <p id="no-passkeys">Create a passkey to sign in without a code next time.</p>
      <ul id="passkeys"></ul>
      <button id="add">Create a passkey</button>
      <button id="logout">Sign out</button>
    </section>
    <p id="message" role="status"></p>
    <script type="module">
      const element = (id) => document.getElementById(id);

      const call = async (method, path, body) => {
        const response = await fetch('/api/auth/' + path, {
          method,
          ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
        });
        if (!response.ok) {
          const problem = await response.json().catch(() => ({}));
          throw Object.assign(new Error(problem.error ?? 'Request failed (' + response.status + ')'), problem);
        }
        return response.status === 204 ? null : response.json();
      };

      const requirePasskeySupport = () => {
        if (!window.PublicKeyCredential?.parseCreationOptionsFromJSON)
          throw new Error('This browser is too old for passkeys. Please update it.');
      };

      const login = async () => {
        requirePasskeySupport();
        const publicKey = PublicKeyCredential.parseRequestOptionsFromJSON(await call('POST', 'login/options'));
        await call('POST', 'login/verify', await navigator.credentials.get({ publicKey }));
      };

      // Adding or removing a passkey needs a recent sign-in, so ask for the passkey again when it is refused.
      const confirmed = async (action) => {
        try {
          return await action();
        } catch (error) {
          if (error.reason !== 'passkey-needed') throw error;
          await login();
          return action();
        }
      };

      const addPasskey = async () => {
        requirePasskeySupport();
        const options = await confirmed(() => call('POST', 'register/options'));
        const publicKey = PublicKeyCredential.parseCreationOptionsFromJSON(options);
        await call('POST', 'register/verify', await navigator.credentials.create({ publicKey }));
      };

      const showPasskeys = async () => {
        const passkeys = await call('GET', 'passkeys');
        element('no-passkeys').hidden = passkeys.length > 0;
        element('add').textContent = passkeys.length > 0 ? 'Add another passkey' : 'Create a passkey';
        element('passkeys').replaceChildren(
          ...passkeys.map(({ id, createdAt, lastUsedAt, current }) => {
            const date = (value) => new Date(value).toLocaleString();
            const item = document.createElement('li');
            item.textContent =
              'Added ' + date(createdAt) + (lastUsedAt ? ', last used ' + date(lastUsedAt) : ', not used yet') +
              (current ? ' (you signed in with this one)' : '');
            const remove = document.createElement('button');
            remove.textContent = 'Remove';
            remove.addEventListener('click', run(
              () => confirmed(() => call('DELETE', 'passkeys/' + encodeURIComponent(id))),
              'Passkey removed. You can delete it from your device or password manager too.',
            ));
            item.append(remove);
            return item;
          }),
        );
      };

      const refresh = async () => {
        const response = await fetch('/api/auth/me');
        element('signed-in').hidden = !response.ok;
        element('signed-out').hidden = response.ok;
        if (!response.ok) return;
        element('email').textContent = (await response.json()).email;
        element('verify').hidden = true;
        element('verify').reset();
        await showPasskeys();
      };

      const run = (action, done = '') => async (event) => {
        event.preventDefault();
        element('message').textContent = '';
        try {
          await action(event);
          await refresh();
          element('message').textContent = done;
        } catch (error) {
          await refresh();
          element('message').textContent =
            error.name === 'NotAllowedError' ? 'Cancelled or timed out.'
            : error.name === 'InvalidStateError' ? 'This device already has a passkey for your account.'
            : error.message;
        }
      };

      const formData = (event) => Object.fromEntries(new FormData(event.target));

      element('login').addEventListener('click', run(login));
      element('send').addEventListener('submit', run(async (event) => {
        await call('POST', 'email/send', formData(event));
        element('verify').hidden = false;
        element('verify').elements.code.focus();
      }, 'If that address can sign in, a code is on its way. It works for 10 minutes.'));
      element('verify').addEventListener('submit', run((event) => call('POST', 'email/verify', formData(event))));
      element('add').addEventListener('click', run(addPasskey, 'Passkey added.'));
      element('logout').addEventListener('click', run(() => call('POST', 'logout')));
      await refresh();
    </script>
  </body>
</html>`;
