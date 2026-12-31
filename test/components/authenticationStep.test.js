const assert = require("node:assert/strict");
const test = require("node:test");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

const EMPTY_AUTH_DRAFT = {
  authMode: null,
  email: "",
  fullName: "",
  ssoDiscovery: null,
  pendingVerificationEmail: null,
};

function createHarness() {
  return {
    cursor: 0,
    refCursor: 0,
    values: {},
    refs: {},
    socialSignIns: [],
    effects: [],
    cleanups: [],
    debouncedCalls: 0,
    pendingDebounced: null,
    discoveryCalls: [],
    ssoCalls: [],
    discoveryResult: { exists: false },
    discoveryError: null,
    signupResult: {},
    ssoResult: {},
    portalContainers: [],
  };
}

function findElement(node, predicate) {
  if (Array.isArray(node)) {
    for (const child of node) {
      const match = findElement(child, predicate);
      if (match) return match;
    }
    return null;
  }
  if (!node || typeof node !== "object") return null;
  if (predicate(node)) return node;
  return findElement(node.props?.children, predicate);
}

function textContent(node) {
  if (Array.isArray(node)) return node.map(textContent).join("");
  if (typeof node === "string") return node;
  if (!node || typeof node !== "object") return "";
  // Hook-free presentational wrapper: expand it so its interpolated text is visible.
  if (node.type?.name === "BidiInterpolatedText") return textContent(node.type(node.props));
  return textContent(node.props?.children);
}

const isInput = (node) => node.type?.name === "Input";
const inputByPlaceholder = (tree, placeholder) =>
  findElement(tree, (node) => isInput(node) && node.props?.placeholder === placeholder);
// Sign-in shows the address back instead of asking for a name, so a read-only
// field is how "this is the password step for a known account" reads.
const readOnlyEmailField = (tree) =>
  findElement(tree, (node) => isInput(node) && node.props?.readOnly === true);
const passwordField = (tree) =>
  findElement(tree, (node) => isInput(node) && node.props?.type === "password");
const providerTile = (tree, label) =>
  findElement(
    tree,
    (node) =>
      node.type?.name === "ProviderTile" && (label === undefined || node.props?.label === label)
  );
const buttonLabelled = (tree, label) =>
  findElement(tree, (node) => node.type?.name === "Button" && textContent(node) === label);

async function settleAsyncHandler() {
  await new Promise((resolve) => setImmediate(resolve));
}

async function createAuthenticationRenderer(t) {
  installBrowserGlobals(t, { window: { electronAPI: {} } });
  // The compact Back control is portalled to body (it has to out-stack the
  // onboarding shell's drag band), so rendering reads document.body.
  const originalDocument = globalThis.document;
  globalThis.document = { body: {} };
  t.after(() => {
    delete globalThis.__authenticationStepHarness;
    if (originalDocument === undefined) delete globalThis.document;
    else globalThis.document = originalDocument;
  });

  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-authentication-step-",
    noExternal: ["react", "react-dom", "react-i18next"],
    mockModules: {
      "/stores/affiliateStore": `export function useAffiliateStore() { return { enabled: false }; }`,
      // A minimal renderer rather than react-dom: it returns the element tree so
      // the assertions can read rendered output, and it collects effects so the
      // render helper can run them. Nothing here is keyed on hook call order.
      react: `
        export default {};
        export function useState(initialValue) {
          const harness = globalThis.__authenticationStepHarness;
          const slot = harness.cursor++;
          if (!(slot in harness.values)) {
            harness.values[slot] = typeof initialValue === "function" ? initialValue() : initialValue;
          }
          return [harness.values[slot], (nextValue) => {
            harness.values[slot] = typeof nextValue === "function"
              ? nextValue(harness.values[slot])
              : nextValue;
          }];
        }
        export function useCallback(callback) { return callback; }
        export function useEffect(effect) {
          globalThis.__authenticationStepHarness.effects.push(effect);
        }
        export function useRef(initialValue) {
          const harness = globalThis.__authenticationStepHarness;
          const slot = harness.refCursor++;
          if (!(slot in harness.refs)) harness.refs[slot] = { current: initialValue };
          return harness.refs[slot];
        }
      `,
      "/jsx-dev-runtime": `
        export const Fragment = Symbol.for("react.fragment");
        export function jsxDEV(type, props, key) { return { type, props, key }; }
      `,
      "react-i18next": `
        export function useTranslation() {
          return { t(key, options) { return options ? key + ":" + JSON.stringify(options) : key; } };
        }
      `,
      // Records the pending write instead of firing it, so the test can tell a
      // scheduled draft apart from a persisted one.
      "/hooks/useDebouncedCallback": `
        export function useDebouncedCallback(callback) {
          const harness = globalThis.__authenticationStepHarness;
          harness.pendingDebounced = callback;
          return () => { harness.debouncedCalls += 1; };
        }
      `,
      "/hooks/useAuth": `
        export function useAuth() {
          return { isLoaded: true, isSignedIn: false, user: null };
        }
      `,
      "/lib/auth": `
        export const AUTH_URL = "https://auth.example.test";
        export const authClient = {
          signUp: {
            async email(payload) {
              const harness = globalThis.__authenticationStepHarness;
              harness.signupPayload = payload;
              return harness.signupResult;
            },
          },
          signIn: { async email() { return {}; } },
        };
        export async function signInWithSocial(provider) {
          globalThis.__authenticationStepHarness.socialSignIns.push(provider);
          return {};
        }
        export async function signInWithSSO(email) {
          const harness = globalThis.__authenticationStepHarness;
          harness.ssoCalls.push(email);
          return harness.ssoResult;
        }
        export function updateLastSignInTime() {}
      `,
      "/lib/emailAuthDiscovery": `
        export async function discoverEmailAuth(email, authUrl) {
          const harness = globalThis.__authenticationStepHarness;
          harness.discoveryCalls.push({ email, authUrl });
          if (harness.discoveryError) throw harness.discoveryError;
          return harness.discoveryResult;
        }
      `,
      // Keep portalled children in the returned tree so findElement still
      // reaches them; this harness walks elements rather than mounting a DOM.
      // The container is recorded so the escape-the-drag-band contract is
      // asserted rather than stubbed away.
      "react-dom": `export function createPortal(children, container) {
        globalThis.__authenticationStepHarness.portalContainers.push(container);
        return children;
      }`,
      "/utils/logger": `export default { error() {} };`,
      // Off-macOS on purpose: a platform gate around a provider fails the
      // Apple sign-in test instead of passing on the Node default.
      "/utils/platform": `export function getCachedPlatform() { return "linux"; }`,
      "/ForgotPasswordView": `export default function ForgotPasswordView() { return null; }`,
      "/OnboardingShell": `
        export function CompactOnboardingFrame(props) { return props.children; }
      `,
      "/ui/button": `export function Button() { return null; }`,
      "/ui/input": `export function Input() { return null; }`,
      "/components/icons": `
        const Icon = () => null;
        export { Icon as AlertCircle, Icon as ArrowRight, Icon as Building2, Icon as Check,
          Icon as Loader2, Icon as ChevronLeft };
      `,
    },
  });
  const { default: AuthenticationStep } = await vite.ssrLoadModule(
    "/components/AuthenticationStep.tsx"
  );
  const props = { onAuthComplete() {}, onNeedsVerification() {} };

  const render = (harness, overrides = {}) => {
    globalThis.__authenticationStepHarness = harness;
    harness.cursor = 0;
    harness.refCursor = 0;
    harness.effects = [];
    const tree = AuthenticationStep({ ...props, ...overrides });
    // Running the collected effects is what makes the draft ref, the scheduled
    // write and the unmount flush observable.
    harness.cleanups = harness.effects
      .map((effect) => effect())
      .filter((cleanup) => typeof cleanup === "function");
    return tree;
  };
  const typeEmail = (harness, address, overrides) => {
    const tree = render(harness, overrides);
    const field = inputByPlaceholder(tree, "auth.emailStep.emailPlaceholder");
    assert.ok(field, "the welcome view should offer an email field");
    field.props.onChange({ target: { value: address } });
    return tree;
  };
  const submitEmail = async (harness, address, overrides) => {
    typeEmail(harness, address, overrides);
    const form = findElement(render(harness, overrides), (node) => node.type === "form");
    assert.ok(form, "email form should render");
    form.props.onSubmit({ preventDefault() {} });
    await settleAsyncHandler();
    return render(harness, overrides);
  };

  return { render, typeEmail, submitEmail };
}

test("email authentication discovers accounts, restores drafts, and persists them once per pause", async (t) => {
  const { render, typeEmail, submitEmail } = await createAuthenticationRenderer(t);

  const existingAccount = createHarness();
  existingAccount.discoveryResult = { exists: true };
  const signIn = await submitEmail(existingAccount, "returning@example.com");
  assert.equal(readOnlyEmailField(signIn)?.props.value, "returning@example.com");
  assert.ok(passwordField(signIn), "a known account goes straight to the password step");
  assert.match(textContent(signIn), /auth\.passwordForm\.signIn/);
  assert.match(textContent(signIn), /auth\.passwordForm\.forgotPassword/);
  assert.ok(existingAccount.portalContainers.length > 0, "the compact Back should be portalled");
  assert.ok(
    existingAccount.portalContainers.every((container) => container === globalThis.document.body),
    "the compact Back must escape the shell's drag band through document.body"
  );
  assert.deepEqual(existingAccount.discoveryCalls, [
    { email: "returning@example.com", authUrl: "https://auth.example.test" },
  ]);

  // Regression test for #1700: the gate rejected any local part containing "+",
  // so accounts the website had already created with a plus alias could not sign
  // in from the app — on any surface, since this step backs all of them.
  const plusAlias = createHarness();
  plusAlias.discoveryResult = { exists: true };
  const aliasSignIn = await submitEmail(plusAlias, "user+tag@example.com");
  assert.deepEqual(
    plusAlias.discoveryCalls,
    [{ email: "user+tag@example.com", authUrl: "https://auth.example.test" }],
    "a plus-addressed alias must reach discovery unchanged"
  );
  assert.equal(readOnlyEmailField(aliasSignIn)?.props.value, "user+tag@example.com");
  assert.doesNotMatch(textContent(aliasSignIn), /auth\.errors\./);

  // Replacing the plus gate kept a shape check, so input the server could only
  // reject on a round trip still never leaves the welcome view.
  const malformedEmail = createHarness();
  const rejected = await submitEmail(malformedEmail, "not-an-email");
  assert.deepEqual(
    malformedEmail.discoveryCalls,
    [],
    "a malformed address must never reach discovery"
  );
  assert.match(textContent(rejected), /auth\.errors\.invalidEmail/);

  const newAccount = createHarness();
  const signUp = await submitEmail(newAccount, "new@example.com");
  assert.ok(
    inputByPlaceholder(signUp, "auth.passwordForm.fullNamePlaceholder"),
    "an unknown address asks for a name"
  );
  assert.match(textContent(signUp), /auth\.passwordForm\.createAccountButton/);

  // A self-hosted deployment without the discovery endpoint still gets sign-up,
  // and no error for the missing endpoint.
  const missingEndpoint = createHarness();
  missingEndpoint.discoveryResult = null;
  const selfHosted = await submitEmail(missingEndpoint, "user@selfhosted.example");
  assert.ok(inputByPlaceholder(selfHosted, "auth.passwordForm.fullNamePlaceholder"));
  assert.doesNotMatch(textContent(selfHosted), /auth\.errors\./);

  const unavailableDiscovery = createHarness();
  unavailableDiscovery.discoveryError = new Error("offline");
  const offline = await submitEmail(unavailableDiscovery, "user@example.com");
  assert.ok(providerTile(offline), "an unreachable check must not advance the flow");
  assert.match(textContent(offline), /auth\.errors\.failedUserCheck/);

  const ssoAccount = createHarness();
  ssoAccount.discoveryResult = {
    exists: true,
    sso: { available: true, required: false, domain: "example.com" },
  };
  const company = await submitEmail(ssoAccount, "user@example.com");
  assert.match(textContent(company), /auth\.sso\.companySignInTitle/);
  assert.match(textContent(company), /auth\.sso\.availableDescription:\{"domain":"example\.com"\}/);
  const useEmailInstead = buttonLabelled(company, "auth.sso.useEmailInstead");
  assert.ok(useEmailInstead, "an optional SSO domain keeps the password route open");
  useEmailInstead.props.onClick();
  assert.ok(
    readOnlyEmailField(render(ssoAccount)),
    "leaving SSO for an existing account lands on sign-in"
  );

  const directSso = createHarness();
  const ssoTile = providerTile(typeEmail(directSso, "person@company.test"), "SSO");
  assert.ok(ssoTile, "SSO provider tile should render");
  ssoTile.props.onClick();
  const ssoScreen = render(directSso);
  assert.match(textContent(ssoScreen), /auth\.sso\.workEmailLabel/);
  const ssoForm = findElement(ssoScreen, (node) => node.type === "form");
  assert.ok(ssoForm, "SSO work-email form should render after choosing SSO");
  ssoForm.props.onSubmit({ preventDefault() {} });
  await settleAsyncHandler();
  assert.deepEqual(directSso.ssoCalls, ["person@company.test"]);

  // A resumed draft restores the identity fields only. The SSO work-email screen
  // is transient, so a returning user lands back on the provider choices.
  const resumedWelcome = createHarness();
  const resumedTree = render(resumedWelcome, {
    resumeState: { ...EMPTY_AUTH_DRAFT, email: "resume@company.test", fullName: "Resume User" },
  });
  assert.equal(
    inputByPlaceholder(resumedTree, "auth.emailStep.emailPlaceholder").props.value,
    "resume@company.test"
  );
  assert.ok(
    providerTile(resumedTree),
    "a resumed draft should reopen the provider choices, not the SSO email step"
  );

  const resumedSignUp = createHarness();
  const resumedSignUpTree = render(resumedSignUp, {
    resumeState: {
      ...EMPTY_AUTH_DRAFT,
      authMode: "sign-up",
      email: "resume@company.test",
      fullName: "Resume User",
    },
  });
  assert.equal(
    inputByPlaceholder(resumedSignUpTree, "auth.passwordForm.fullNamePlaceholder").props.value,
    "Resume User"
  );

  const duplicateRace = createHarness();
  const raceSignUp = await submitEmail(duplicateRace, "returning@example.com");
  inputByPlaceholder(raceSignUp, "auth.passwordForm.fullNamePlaceholder").props.onChange({
    target: { value: "Returning User" },
  });
  passwordField(render(duplicateRace)).props.onChange({ target: { value: "password123" } });
  duplicateRace.signupResult = {
    error: {
      code: "USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL",
      message: "A localized duplicate-account response",
    },
  };
  const signupForm = findElement(render(duplicateRace), (node) => node.type === "form");
  assert.ok(signupForm, "sign-up form should render");
  await signupForm.props.onSubmit({ preventDefault() {} });
  const afterRace = render(duplicateRace);
  assert.ok(readOnlyEmailField(afterRace), "a duplicate account switches to sign-in");
  assert.equal(passwordField(afterRace).props.value, "", "the password is cleared for the retry");
  assert.match(textContent(afterRace), /auth\.errors\.accountExistsSignIn/);

  // The resume draft is written once per typing pause, never per keystroke, and
  // carries only the fields this step owns.
  const drafting = createHarness();
  const draftWrites = [];
  const draftProps = {
    resumeState: EMPTY_AUTH_DRAFT,
    onResumeStateChange: (patch) => draftWrites.push(patch),
  };
  typeEmail(drafting, "typed@example.com", draftProps);
  render(drafting, draftProps);
  assert.deepEqual(draftWrites, [], "typing must not persist per keystroke");
  assert.ok(drafting.debouncedCalls >= 2, "every change schedules the debounced write");
  drafting.pendingDebounced();
  assert.deepEqual(draftWrites, [
    { authMode: null, email: "typed@example.com", fullName: "", ssoDiscovery: null },
  ]);

  // Sign-up unmounts this step on its way to verification, so the flush has to
  // cover the write the debounce still had pending.
  const abandoned = createHarness();
  const flushedWrites = [];
  const flushProps = {
    resumeState: EMPTY_AUTH_DRAFT,
    onResumeStateChange: (patch) => flushedWrites.push(patch),
  };
  typeEmail(abandoned, "gone@example.com", flushProps);
  render(abandoned, flushProps);
  assert.deepEqual(flushedWrites, []);
  assert.ok(abandoned.cleanups.length > 0, "the flush effect should register a cleanup");
  abandoned.cleanups.forEach((cleanup) => cleanup());
  assert.deepEqual(flushedWrites, [
    { authMode: null, email: "gone@example.com", fullName: "", ssoDiscovery: null },
  ]);
});

test("Apple sign-in is offered off macOS and shares the browser sign-in gate", async (t) => {
  const { render } = await createAuthenticationRenderer(t);

  const harness = createHarness();
  const appleTile = providerTile(render(harness), "Apple");
  assert.ok(appleTile, "Apple sign-in should render on Linux");
  await appleTile.props.onClick();
  assert.deepEqual(harness.socialSignIns, ["apple"]);

  globalThis.window.electronAPI.getOAuthProtocolRegistered = async () => false;
  const unregistered = createHarness();
  render(unregistered);
  await settleAsyncHandler();
  const blockedTile = providerTile(render(unregistered), "Apple");
  assert.equal(blockedTile.props.disabled, true);
  assert.equal(blockedTile.props.title, "auth.social.protocolUnavailable");
});

test("every way of signing in reports that it began before it can finish", async (t) => {
  const { render, submitEmail } = await createAuthenticationRenderer(t);
  const track = (harness) => {
    const seen = [];
    return {
      seen,
      onBeginAuth: () =>
        seen.push({
          social: harness.socialSignIns.length,
          sso: harness.ssoCalls.length,
          signedUp: Boolean(harness.signupPayload),
        }),
    };
  };
  const beforeAnyRequest = [{ social: 0, sso: 0, signedUp: false }];

  const social = createHarness();
  const socialAuth = track(social);
  await providerTile(render(social, socialAuth), "Google").props.onClick();
  assert.deepEqual(socialAuth.seen, beforeAnyRequest);
  assert.deepEqual(social.socialSignIns, ["google"]);

  const sso = createHarness();
  sso.discoveryResult = {
    exists: true,
    sso: { available: true, required: true, domain: "example.com" },
  };
  const ssoAuth = track(sso);
  // A company that requires SSO goes straight to it from the address.
  await submitEmail(sso, "user@example.com", ssoAuth);
  assert.deepEqual(ssoAuth.seen, beforeAnyRequest);
  assert.deepEqual(sso.ssoCalls, ["user@example.com"]);

  const signUp = createHarness();
  const signUpAuth = track(signUp);
  await submitEmail(signUp, "new@example.com", signUpAuth);
  assert.deepEqual(signUpAuth.seen, [], "looking an address up isn't signing in");
  const form = findElement(render(signUp, signUpAuth), (node) => node.type === "form");
  await form.props.onSubmit({ preventDefault() {} });
  assert.deepEqual(signUpAuth.seen, beforeAnyRequest);
  assert.equal(signUp.signupPayload.email, "new@example.com");
});

test("browser sign-in status preserves loading during exchange and handles cancel/failure", async (t) => {
  const { render, submitEmail } = await createAuthenticationRenderer(t);
  const focusListeners = new Set();
  let statusListener = null;

  globalThis.window.addEventListener = (event, fn) => {
    if (event === "focus") focusListeners.add(fn);
  };
  globalThis.window.removeEventListener = (event, fn) => {
    if (event === "focus") focusListeners.delete(fn);
  };
  globalThis.window.electronAPI.onBrowserSignInStatus = (cb) => {
    statusListener = cb;
    return () => {
      if (statusListener === cb) statusListener = null;
    };
  };

  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => t.mock.timers.reset());

  const harness = createHarness();
  render(harness);
  assert.ok(statusListener, "should subscribe to browser sign-in status");

  // Unsolicited failed status while idle must not show an error.
  statusListener({ status: "failed", reason: "token_in_link" });
  let tree = render(harness);
  assert.doesNotMatch(textContent(tree), /auth\.errors\.generic/);

  const googleTile = providerTile(tree, "Google");
  assert.ok(googleTile, "Google sign-in tile should render");
  await googleTile.props.onClick();

  tree = render(harness);
  assert.equal(providerTile(tree, "Google").props.loading, true);

  // Window regains focus, scheduling the 1s timeout, before exchanging begins.
  for (const listener of focusListeners) listener();
  statusListener({ status: "exchanging" });
  t.mock.timers.tick(1500);
  tree = render(harness);
  assert.equal(
    providerTile(tree, "Google").props.loading,
    true,
    "exchanging must cancel the focus timeout and keep the spinner active"
  );

  // Additional focus while exchanging also keeps the spinner active.
  for (const listener of focusListeners) listener();
  t.mock.timers.tick(1500);
  tree = render(harness);
  assert.equal(providerTile(tree, "Google").props.loading, true);

  // Cancelling an account switch clears loading without showing an error.
  statusListener({ status: "cancelled" });
  tree = render(harness);
  assert.equal(providerTile(tree, "Google").props.loading, false);
  assert.doesNotMatch(textContent(tree), /auth\.errors\.generic/);

  // Late exchanging arriving AFTER the 1s focus timeout re-engages loading until failure.
  await providerTile(tree, "Google").props.onClick();
  tree = render(harness);
  assert.equal(providerTile(tree, "Google").props.loading, true);
  for (const listener of focusListeners) listener();
  t.mock.timers.tick(1500);
  tree = render(harness);
  assert.equal(providerTile(tree, "Google").props.loading, false);

  statusListener({ status: "exchanging" });
  tree = render(harness);
  assert.equal(
    providerTile(tree, "Google").props.loading,
    true,
    "late exchanging must restore the spinner for the pending provider"
  );
  for (const listener of focusListeners) listener();
  t.mock.timers.tick(1500);
  tree = render(harness);
  assert.equal(providerTile(tree, "Google").props.loading, true);

  statusListener({ status: "failed", reason: "not_redeemed" });
  tree = render(harness);
  assert.equal(providerTile(tree, "Google").props.loading, false);
  assert.match(textContent(tree), /auth\.errors\.generic/);

  // Unsolicited failed status on the email/password step must not overwrite the form.
  const emailHarness = createHarness();
  emailHarness.discoveryResult = { exists: true };
  await submitEmail(emailHarness, "returning@example.com");
  statusListener({ status: "failed", reason: "unknown_state" });
  const passwordTree = render(emailHarness);
  assert.ok(passwordField(passwordTree));
  assert.doesNotMatch(textContent(passwordTree), /auth\.errors\.generic/);
});
