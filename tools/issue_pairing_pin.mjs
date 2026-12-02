import { issuePairingPin } from './public_pairing.mjs';

if (process.argv.length !== 3) {
  console.error('Usage: node tools/issue_pairing_pin.mjs /path/to/private-pairing-directory');
  process.exit(1);
}
console.log(issuePairingPin(process.argv[2]));
