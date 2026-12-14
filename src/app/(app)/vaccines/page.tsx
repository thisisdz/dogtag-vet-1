import {PageHeader} from "@/components/shell/PageHeader";
import {connectToDatabase} from "@/lib/db";
import {getClinicSettings} from "@/lib/models/ClinicSettings";
import {requireGroomMode} from "@/app/(app)/vaccines/groomOnly";
import {VaccineInbox} from "@/app/(app)/vaccines/VaccineInbox";

export default async function VaccineInboxPage() {
  requireGroomMode();
  await connectToDatabase();
  const settings = await getClinicSettings();
  return (
    <>
      <PageHeader
        title="Vaccine inbox"
        description="Vaccination records and PDFs owners sent with their bookings. They're opened and checked in this browser, saved to your computer, then deleted from DogTag."
      />
      <VaccineInbox groomerName={settings.businessProfile?.name ?? "Groomer"} />
    </>
  );
}
