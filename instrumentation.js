export async function register() {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  const { cloudflareOnlyEnabled, installCloudflareOnlyProxy } = await import('./src/lib/cloudflareOnlyProxy');
  if (cloudflareOnlyEnabled()) {
    installCloudflareOnlyProxy();
    return;
  }
  const { installCloudflareRestProxy } = await import('./src/lib/cloudflareRestProxy');
  installCloudflareRestProxy();
}
