import React from 'react';
import styles from './css/MoveToV2Banner.module.css';
import { BEEPORT_V2_URL } from './constants';

/**
 * Shown in place of the Buy form: V1 no longer sells new storage.
 */
const MoveToV2Banner: React.FC = () => {
  return (
    <div className={styles.banner} role="status">
      <h2 className={styles.title}>Buying new storage has moved to Beeport V2</h2>
      <p className={styles.text}>
        In Beeport V2, the storage you buy belongs to your wallet, and your browser prepares the
        uploads itself. This version no longer sells new storage.
      </p>
      <p className={styles.text}>
        Storage you bought here still works: use the <strong>Upload</strong> tab to upload with it
        or top it up.
      </p>
      <a className={styles.button} href={BEEPORT_V2_URL}>
        Go to Beeport V2
      </a>
    </div>
  );
};

export default MoveToV2Banner;
