import { createFileRoute, redirect } from "@tanstack/react-router";
import { getApiV1Setup } from "@scalius/api-client/sdk";
import { SetupForm } from "~/components/auth/SetupForm";
import { apiData } from "~/lib/api";
import { readDashboardSession } from "~/lib/auth-guards";
import { pageHead } from "~/i18n/page-titles";

export const Route = createFileRoute("/auth/setup")({
  beforeLoad: async () => {
    // Only accessible while no administrator exists.
    const { adminExists } = await readDashboardSession();
    if (adminExists) throw redirect({ to: "/auth/login" });
  },
  // The API always requires the setup token, so the fallback is `true`: a
  // failed status read still shows the key field instead of hiding it. The
  // API rejects a missing or wrong token anyway, so the gate is never
  // weakened by guessing here.
  loader: async () => ({
    setupTokenRequired: await apiData(getApiV1Setup())
      .then((status) => status.setupTokenRequired === true)
      .catch(() => true),
  }),
  head: () => pageHead("setup"),
  component: SetupPage,
});

function SetupPage() {
  const { setupTokenRequired } = Route.useLoaderData();
  return <SetupForm setupTokenRequired={setupTokenRequired} />;
}
