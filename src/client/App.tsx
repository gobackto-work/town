import { SignIn } from "./SignIn.tsx";
import { Workspaces } from "./Workspaces.tsx";
import { useSession } from "./useSession.ts";

export function App() {
  const session = useSession();

  // Rendered rather than shown as an error, so a slow first request does not flash a
  // sign-in link at someone who is already signed in.
  if (session.loading) {
    return (
      <main>
        <p className="empty">Loading&hellip;</p>
      </main>
    );
  }

  if (session.user === null) return <main><SignIn error={session.error} /></main>;
  if (session.user.accountPreview === true) {
    return (
      <main>
        <h1>town</h1>
        <p>Signed in as {session.user.name ?? session.user.login}.</p>
        <p>Workspaces are not available in this preview.</p>
        <form action="/auth/logout" method="post">
          <button type="submit" className="secondary">Sign out</button>
        </form>
      </main>
    );
  }
  return <main><Workspaces user={session.user} /></main>;
}
