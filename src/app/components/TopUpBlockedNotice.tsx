import { BEEPORT_V1_URL } from './constants';
import type { TopUpEligibility } from './PostageContract';
import styles from './css/SwapComponent.module.css';

interface TopUpBlockedNoticeProps {
  batchId: string;
  reason: Exclude<TopUpEligibility, 'registered'>;
  onRetry: () => void;
}

/** Beeport V1 reads the same `?topup=<batchId>` parameter. */
function v1TopUpUrl(batchId: string): string {
  const url = new URL(BEEPORT_V1_URL);
  url.searchParams.set('topup', batchId);
  return url.toString();
}

/** Replaces the payment form when the batch in `?topup=` cannot be topped up here. */
const TopUpBlockedNotice: React.FC<TopUpBlockedNoticeProps> = ({ batchId, reason, onRetry }) => {
  if (reason === 'unregistered') {
    return (
      <div className={`${styles.warningMessage} ${styles.topUpNotice}`} role="alert">
        <p>
          <strong>You cannot top up this storage here.</strong>
        </p>
        <p>
          It was not created in this version of Beeport. If you bought it in Beeport V1, top it up
          there. Nothing was charged.
        </p>
        <a className={styles.button} href={v1TopUpUrl(batchId)}>
          Top up in Beeport V1
        </a>
      </div>
    );
  }

  return (
    <div className={`${styles.warningMessage} ${styles.topUpNotice}`} role="alert">
      <p>
        <strong>
          {reason === 'not-found' ? 'Storage not found' : 'Could not check this storage'}
        </strong>
      </p>
      <p>
        {reason === 'not-found'
          ? 'This storage is not on the blockchain. It may have expired, or the link may be wrong. Nothing was charged.'
          : 'The blockchain did not answer, so we cannot tell if this storage can be topped up. Nothing was charged.'}
      </p>
      <button type="button" className={styles.button} onClick={onRetry}>
        Try again
      </button>
    </div>
  );
};

export default TopUpBlockedNotice;
