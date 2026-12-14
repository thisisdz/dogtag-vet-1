import {auth} from "@/auth";
import {PageHeader} from "@/components/shell/PageHeader";
import {requireGroomMode} from "@/app/(app)/vaccines/groomOnly";
import {RecordsKeyPanel} from "@/app/(app)/vaccines/key/RecordsKeyPanel";

export default async function RecordsKeyPage() {
  requireGroomMode();
  const session = await auth();
  return (
    <>
      <PageHeader
        title="Records key"
        description="The key that lets this computer open the vaccination records owners send from the DogTag app. Only your browser holds it - DogTag can't read the records."
      />
      <RecordsKeyPanel isOwner={session?.user?.role === "owner"} />
    </>
  );
}
