import { captureAffiliateArrival, isAffiliateDomainLink } from '@/lib/affiliateLink';
import { capturePendingSharedImportId, isSharedImportUrl } from '@/lib/sharedCallImportLink';

export function redirectSystemPath({ path }: { path: string; initial: boolean }) {
  if (isSharedImportUrl(path)) {
    capturePendingSharedImportId(path);
    return path;
  }
  return captureAffiliateArrival(path) || isAffiliateDomainLink(path) ? '/' : path;
}
