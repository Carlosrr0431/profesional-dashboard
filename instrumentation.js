export async function register() {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  const { installCloudflareRestProxy } = await import('./src/lib/cloudflareRestProxy');
  installCloudflareRestProxy();
}
