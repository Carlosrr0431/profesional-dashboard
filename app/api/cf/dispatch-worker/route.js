import { callCloudflareOnly } from '../../../../src/lib/cfOnlyCron';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request) {
  return callCloudflareOnly('/cf/dispatch', request);
}
