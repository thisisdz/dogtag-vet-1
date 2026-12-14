import {auth} from "@/auth";
import {PageHeader} from "@/components/shell/PageHeader";
import {connectToDatabase} from "@/lib/db";
import {getClinicSettings} from "@/lib/models/ClinicSettings";
import {getGroomSettings} from "@/lib/models/Groom";
import {requireGroomMode} from "@/app/(app)/vaccines/groomOnly";
import {SavedRecords} from "@/app/(app)/vaccines/records/SavedRecords";

export default async function SavedRecordsPage() {
  requireGroomMode();
  await connectToDatabase();
  const [session, groom, settings] = await Promise.all([auth(), getGroomSettings(), getClinicSettings()]);
  return (
    <>
      <PageHeader
        title="Saved records"
        description="Vaccination PDFs received on this computer. DogTag keeps no copy, so back up your records folder - or download everything here as a zip."
      />
      <SavedRecords
        isOwner={session?.user?.role === "owner"}
        initialRetentionYears={groom.retentionYears}
        groomerName={settings.businessProfile?.name ?? "Groomer"}
      />
    </>
  );
}
