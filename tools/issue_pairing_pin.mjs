import { issuePairingPin, revokePairing } from './public_pairing.mjs';

const [directory, option, ...extra] = process.argv.slice(2);
if (!directory || directory.startsWith('-') || (option && option !== '--revoke-all') || extra.length) {
  console.error('Usage: node tools/issue_pairing_pin.mjs /path/to/private-pairing-directory [--revoke-all]');
  process.exit(1);
}
if (option === '--revoke-all') {
  revokePairing(directory);
  console.log('Pairing key rotated. Reload or restart the gateway to apply it.');
} else {
  console.log(issuePairingPin(directory));
}
