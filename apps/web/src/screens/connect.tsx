import { sourceSchema } from '@decoyline/contracts';
import { useNavigate } from 'react-router';

import { AddressForm, ReaderAccount } from './address-form.tsx';
import type { Address } from './address-form.tsx';
import { call } from '../api/client.ts';
import { useAction } from '../api/queries.ts';
import { Problem, Title } from '../ui/parts.tsx';
import { to } from '../ui/place.tsx';

/** How do I start? (FR-SRC-01, blueprint S6) */
export default function ConnectScreen() {
  const navigate = useNavigate();
  const connect = useAction(['session'], (address: Address) =>
    call('POST', '/v1/sources', sourceSchema, address),
  );
  return (
    <>
      <Title about="Decoyline only reads it, and refuses an account that can write.">
        Connect a database
      </Title>
      <div className="pair">
        <AddressForm
          onSave={(address) => {
            connect.mutate(address, {
              onSuccess: ({ id }) => void navigate(to('/database', id)),
            });
          }}
        >
          <Problem error={connect.error} />
          <button type="submit" className="go" disabled={connect.isPending}>
            Connect
          </button>
        </AddressForm>
        <ReaderAccount />
      </div>
    </>
  );
}
