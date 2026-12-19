import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

import '../assets/tokens.css';
import './app.css';
import lockup from '../assets/logo/decoyline-lockup.svg';
import lockupInverse from '../assets/logo/decoyline-lockup-inverse.svg';

/** A placeholder: the screens of system-design/05-ui-ux are built in M7. */
function App() {
  return (
    <main>
      <h1>
        <picture>
          <source srcSet={lockupInverse} media="(prefers-color-scheme: dark)" />
          <img src={lockup} alt="Decoyline" />
        </picture>
      </h1>
      <p>The interface isn&apos;t built yet.</p>
    </main>
  );
}

const root = document.getElementById('root');
if (!root) throw new Error('index.html has no #root');
createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
