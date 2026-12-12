// A global npm upgrade may refresh an existing opt-in. Local dependencies,
// npx and fresh installs must not create a profile or register any hooks.
if (process.env.npm_config_global === 'true') {
  const { refreshRules } = await import('./setup.js');
  await refreshRules();
}
