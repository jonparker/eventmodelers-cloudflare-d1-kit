// The sign-in page at GET /api/auth. It uses the browser's own WebAuthn JSON methods, so it needs no library.
// A project's front end can replace it by making the same calls.
export const passkeyPage = (signup: 'open' | 'code' | 'closed'): string => `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Sign in</title>
    <style>
      body { font-family: sans-serif; max-width: 24rem; margin: 3rem auto; padding: 0 1rem; }
      input, button { display: block; width: 100%; box-sizing: border-box; margin: 0.5rem 0; padding: 0.6rem; font: inherit; }
      [hidden] { display: none; }
    </style>
  </head>
  <body>
    <section id="signed-out" hidden>
      <h1>Sign in</h1>
      <button id="login">Sign in with a passkey</button>
      ${
        signup === 'closed'
          ? ''
          : `<h2>New here?</h2>
      <form id="signup">
        <label>Name <input name="name" maxlength="64" autocomplete="username" required /></label>
        ${signup === 'code' ? '<label>Sign-up code <input name="signupCode" type="password" autocomplete="off" required /></label>' : ''}
        <button>Create a passkey</button>
      </form>`
      }
    </section>
    <section id="signed-in" hidden>
      <h1>Signed in as <span id="name"></span></h1>
      <p><a href="/api-docs">API docs</a></p>
      <button id="add">Add another passkey</button>
      <button id="logout">Sign out</button>
    </section>
    <p id="message" role="status"></p>
    <script type="module">
      const element = (id) => document.getElementById(id);

      const post = async (path, body = {}) => {
        const response = await fetch('/api/auth/' + path, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        if (!response.ok) {
          const problem = await response.json().catch(() => ({}));
          throw new Error(problem.error ?? 'Request failed (' + response.status + ')');
        }
        return response.status === 204 ? null : response.json();
      };

      const register = async (details) => {
        const publicKey = PublicKeyCredential.parseCreationOptionsFromJSON(await post('register/options', details));
        await post('register/verify', await navigator.credentials.create({ publicKey }));
      };

      const login = async () => {
        const publicKey = PublicKeyCredential.parseRequestOptionsFromJSON(await post('login/options'));
        await post('login/verify', await navigator.credentials.get({ publicKey }));
      };

      const refresh = async () => {
        const response = await fetch('/api/auth/me');
        element('signed-in').hidden = !response.ok;
        element('signed-out').hidden = response.ok;
        if (response.ok) element('name').textContent = (await response.json()).name;
      };

      const run = (action, done = '') => async (event) => {
        event.preventDefault();
        element('message').textContent = '';
        try {
          if (!window.PublicKeyCredential?.parseCreationOptionsFromJSON)
            throw new Error('This browser is too old for passkeys. Please update it.');
          await action(event);
          await refresh();
          element('message').textContent = done;
        } catch (error) {
          element('message').textContent =
            error.name === 'NotAllowedError' ? 'Cancelled or timed out.'
            : error.name === 'InvalidStateError' ? 'This device already has a passkey for your account.'
            : error.message;
        }
      };

      element('login').addEventListener('click', run(login));
      element('signup')?.addEventListener('submit', run((event) => register(Object.fromEntries(new FormData(event.target)))));
      element('add').addEventListener('click', run(() => register(), 'Passkey added.'));
      element('logout').addEventListener('click', run(() => post('logout')));
      await refresh();
    </script>
  </body>
</html>`;
