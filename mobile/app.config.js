module.exports = ({ config }) => {
  if (process.env.EXPO_PUBLIC_CLASSROOM_DEMO !== 'true') return config;
  let api;
  try { api = new URL(process.env.EXPO_PUBLIC_API_URL); }
  catch { throw new Error('Set the classroom HTTPS endpoint in EXPO_PUBLIC_API_URL.'); }
  if (api.protocol !== 'https:' || api.username || api.password || api.search || api.hash || !['/api', '/api/'].includes(api.pathname)) {
    throw new Error('The classroom EXPO_PUBLIC_API_URL must be an HTTPS API ending in /api.');
  }
  const projectId = process.env.CLASSROOM_EAS_PROJECT_ID;
  return {
    ...config,
    name: 'Smart-Link Classroom',
    slug: 'smart-link-classroom',
    scheme: 'smart-link-classroom',
    android: { ...config.android, package: 'com.smartlink.classroomdemo' },
    ...(projectId ? { extra: { ...config.extra, eas: { projectId } } } : {}),
  };
};
