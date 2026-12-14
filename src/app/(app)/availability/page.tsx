import {PageHeader} from "@/components/shell/PageHeader";
import {connectToDatabase} from "@/lib/db";
import {AvailabilityException, AvailabilityRule, getBookingSettings} from "@/lib/models/Availability";
import {getClinicSettings} from "@/lib/models/ClinicSettings";
import {listBookablePractitioners} from "@/lib/booking/queries";
import {getServerEnv} from "@/lib/env";
import {auth} from "@/auth";
import {toPlain} from "@/lib/toPlain";
import {BookingConfigSection} from "@/app/(app)/settings/BookingConfigSection";
import {IcsFeedSection} from "@/app/(app)/settings/IcsFeedSection";

/**
 * Availability: weekly hours, blocked dates and booking windows - the same editor as Settings ›
 * Booking, on its own page so a groomer finds it from the menu. The DogTag app reads open slots
 * from it through `GET /v1/booking/availability`.
 */
export default async function AvailabilityPage() {
  await connectToDatabase();
  const [settings, bookingSettings, rules, exceptions, practitioners, session] = await Promise.all([
    getClinicSettings(),
    getBookingSettings(),
    AvailabilityRule.find({}).lean().then(toPlain),
    AvailabilityException.find({}).sort({date: 1}).lean().then(toPlain),
    listBookablePractitioners(),
    auth(),
  ]);
  return (
    <>
      <PageHeader
        title="Availability"
        description="Set the days and hours you take bookings, and block off dates. Open times show in the DogTag app right away."
      />
      <div className="max-w-3xl space-y-6">
        <BookingConfigSection
          settings={bookingSettings}
          rules={rules}
          exceptions={exceptions}
          practitioners={practitioners}
          isOwner={session?.user?.role === "owner"}
        />
        <IcsFeedSection initialToken={settings.icsFeedToken} publicBaseUrl={getServerEnv().PUBLIC_BASE_URL} />
      </div>
    </>
  );
}
