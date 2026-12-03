import { Container, getContainer } from '@cloudflare/containers';

const RUNTIME_ENV_KEYS = [
  'SUPABASE_URL',
  'SUPABASE_ANON_KEY',
  'SUPABASE_SERVICE_ROLE_KEY',
  'NEXT_PUBLIC_SUPABASE_URL',
  'NEXT_PUBLIC_SUPABASE_ANON_KEY',
  'NEXT_PUBLIC_OSRM_URL',
  'NEXT_PUBLIC_NOMINATIM_URL',
  'NEXT_PUBLIC_MAP_STYLE_URL',
  'NEXT_PUBLIC_GOOGLE_MAPS_API_KEY',
  'GOOGLE_MAPS_API_KEY',
  'OPENAI_API_KEY',
  'CLOUDFLARE_PLATFORM_URL',
  'CLOUDFLARE_PLATFORM_SECRET',
  'CLOUDFLARE_CHATS_URL',
  'CLOUDFLARE_CHATS_SECRET',
  'WHATSMEOW_API_URL',
  'WHATSMEOW_API_KEY',
  'WHATSMEOW_AGENT_CODE',
  'WHATSMEOW_PHONE',
  'WASENDER_API_KEY',
  'WASENDER_BASE_URL',
  'WASENDER_PERSONAL_ACCESS_TOKEN',
  'WASENDER_SESSION_ID',
  'WASENDER_PHONE',
  'SMS_GATEWAY_URL',
  'SMS_GATEWAY_USERNAME',
  'SMS_GATEWAY_PASSWORD',
  'BREVO_SMTP_HOST',
  'BREVO_SMTP_PORT',
  'BREVO_SMTP_USER',
  'BREVO_API_KEY',
  'BREVO_SENDER_EMAIL',
  'BREVO_SENDER_NAME',
  'CRON_SECRET',
  'PAYPERTIC_CLIENT_ID',
  'PAYPERTIC_CLIENT_SECRET',
  'PAYPERTIC_USERNAME',
  'PAYPERTIC_PASSWORD',
  'FIREBASE_PROJECT_ID',
  'FIREBASE_CLIENT_EMAIL',
  'FIREBASE_PRIVATE_KEY',
  'ADMIN_JWT_SECRET',
];

function collectRuntimeEnv(env) {
  const vars = {
    NODE_ENV: 'production',
    PORT: '8080',
    HOSTNAME: '0.0.0.0',
  };
  for (const key of RUNTIME_ENV_KEYS) {
    if (env?.[key] != null && String(env[key]) !== '') {
      vars[key] = String(env[key]);
    }
  }
  return vars;
}

export class DashboardContainer extends Container {
  defaultPort = 8080;
  sleepAfter = '30m';
  enableInternet = true;

  constructor(ctx, env) {
    super(ctx, env, { envVars: collectRuntimeEnv(env) });
    this.envVars = collectRuntimeEnv(env);
  }
}

export default {
  async fetch(request, env) {
    const container = getContainer(env.DASHBOARD_CONTAINER, 'profesional-web-live');
    return container.fetch(request);
  },
};

