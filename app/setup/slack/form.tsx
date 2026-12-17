"use client";

import { useActionState } from "react";
import { saveSlackCredentials, type SlackFormState } from "../actions";

export function SlackCredentialsForm() {
  const [state, action, pending] = useActionState<SlackFormState, FormData>(saveSlackCredentials, {});
  return (
    <form action={action} className="mt-4 space-y-4">
      <div>
        <label htmlFor="clientId" className="block font-medium">
          Client ID
        </label>
        <input id="clientId" name="clientId" required autoComplete="off" className="mt-1 w-full rounded border p-2" />
      </div>
      <div>
        <label htmlFor="clientSecret" className="block font-medium">
          Client Secret
        </label>
        <input id="clientSecret" name="clientSecret" type="password" required autoComplete="off" className="mt-1 w-full rounded border p-2" />
      </div>
      <div>
        <label htmlFor="signingSecret" className="block font-medium">
          Signing Secret
        </label>
        <input id="signingSecret" name="signingSecret" type="password" required autoComplete="off" className="mt-1 w-full rounded border p-2" />
      </div>
      {state.error && (
        <p role="alert" className="text-red-700">
          {state.error}
        </p>
      )}
      <button type="submit" disabled={pending} className="rounded bg-black px-4 py-2 text-white">
        {pending ? "Saving…" : "Save"}
      </button>
    </form>
  );
}
