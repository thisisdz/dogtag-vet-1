import {NextResponse} from "next/server";
import {connectToDatabase} from "@/lib/db";
import {RecordArtifact, type RecordArtifactDoc} from "@/lib/models/RecordArtifact";
import {buildRecordCertificate} from "@/lib/records/certificate";
import {badRequest, notFound, requireStaffSession} from "@/lib/staffApi";

/** `GET /api/records/:id/certificate` - the record's vaccination certificate PDF (the same document
 * emailed to the owner). Only for records that reached the chain: a draft has nothing to certify. */
export async function GET(request: Request, {params}: {params: Promise<{id: string}>}) {
  const {response} = await requireStaffSession();
  if (response) return response;

  const {id: recordId} = await params;
  await connectToDatabase();
  const record = await RecordArtifact.findOne({recordId}, {status: 1}).lean<Pick<RecordArtifactDoc, "status">>();
  if (!record) return notFound("Record not found.");
  if (record.status !== "active" && record.status !== "revoked") return badRequest("Only an issued record has a certificate.");

  const certificate = await buildRecordCertificate(recordId, new URL(request.url).origin);
  if (!certificate) return notFound("Record not found.");
  return new NextResponse(new Uint8Array(certificate.pdf), {
    status: 200,
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": `inline; filename="${certificate.filename}"`,
      "Cache-Control": "private, no-store",
    },
  });
}
