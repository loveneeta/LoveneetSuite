import crypto from "node:crypto";
import forge from "node-forge";
import { PDFDocument, PDFDict, PDFName, PDFHexString, PDFArray, PDFNumber, PDFString, StandardFonts, rgb } from "@cantoo/pdf-lib";

export interface SignPdfOptions {
  signerName: string;
  organization?: string;
  reason?: string;
  location?: string;
  contactInfo?: string;
  pkcs12Buffer?: Buffer;
  pkcs12Password?: string;
  visualStamp?: boolean;
  pageNumber?: number; // 1-based
}

export interface SignatureVerificationResult {
  signed: boolean;
  valid: boolean;
  integrityVerified: boolean;
  signatureCount: number;
  signatures: Array<{
    index: number;
    integrityValid: boolean;
    cryptographicValid: boolean;
    byteRange: number[];
    signedBytesLength: number;
    totalFileBytes: number;
    coversWholeDocument: boolean;
    signerCommonName: string;
    signerOrganization: string;
    issuerCommonName: string;
    serialNumber: string;
    validFrom: string;
    validTo: string;
    fingerprintSha256: string;
    signingTime: string | null;
    reason: string;
    location: string;
    error?: string;
  }>;
}

const PLACEHOLDER_HEX_LEN = 16384; // 8192 bytes reserved for PKCS#7 DER signature

function generateSelfSignedCert(signerName: string, organization: string) {
  const keys = forge.pki.rsa.generateKeyPair(2048);
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = crypto.randomBytes(8).toString("hex");
  const now = new Date();
  cert.validity.notBefore = new Date(now.getTime() - 60_000);
  cert.validity.notAfter = new Date(now.getTime() + 365 * 24 * 3600 * 1000 * 2);

  const attrs = [
    { name: "commonName", value: signerName || "Loveneet Suite Local Signer" },
    { name: "organizationName", value: organization || "Loveneet Suite Offline PKI" },
    { shortName: "OU", value: "Document Security" },
  ];
  cert.setSubject(attrs);
  cert.setIssuer(attrs);
  cert.setExtensions([
    { name: "basicConstraints", cA: false },
    { name: "keyUsage", digitalSignature: true, nonRepudiation: true },
    { name: "extKeyUsage", emailProtection: true, codeSigning: false },
  ]);
  cert.sign(keys.privateKey, forge.md.sha256.create());
  return { cert, privateKey: keys.privateKey, caCerts: [] as forge.pki.Certificate[] };
}

function loadPkcs12(p12Buffer: Buffer, password: string) {
  const p12Der = forge.util.createBuffer(p12Buffer.toString("binary"), "raw");
  const p12Asn1 = forge.asn1.fromDer(p12Der);
  const p12 = forge.pkcs12.pkcs12FromAsn1(p12Asn1, false, password || "");

  let privateKey: forge.pki.PrivateKey | null = null;
  const certs: forge.pki.Certificate[] = [];

  for (const safeContents of p12.safeContents) {
    for (const safeBag of safeContents.safeBags) {
      if (safeBag.key && !privateKey) {
        privateKey = safeBag.key;
      }
      if (safeBag.cert) {
        certs.push(safeBag.cert);
      }
    }
  }
  if (!privateKey || !certs.length) {
    throw new Error("PKCS#12 certificate archive did not contain a usable private key and certificate.");
  }
  return { cert: certs[0], privateKey, caCerts: certs.slice(1) };
}

function certFingerprintSha256(cert: forge.pki.Certificate): string {
  const derBytes = forge.asn1.toDer(forge.pki.certificateToAsn1(cert)).getBytes();
  return crypto.createHash("sha256").update(Buffer.from(derBytes, "binary")).digest("hex").toUpperCase();
}

function getAttr(attrs: forge.pki.CertificateField[], name: string, fallback = ""): string {
  const found = attrs.find((a) => a.name === name || a.shortName === name);
  return found && typeof found.value === "string" ? found.value : fallback;
}

/**
 * Cryptographically signs a PDF with a real PKCS#7 detached signature (adbe.pkcs7.detached)
 * over the exact PDF ByteRange, with optional visible signature block.
 */
export async function signPdfCryptographically(
  inputPdfBytes: Buffer,
  options: SignPdfOptions
): Promise<{ signedPdf: Buffer; certificateInfo: { commonName: string; organization: string; serialNumber: string; fingerprintSha256: string; validFrom: string; validTo: string; selfSigned: boolean } }> {
  const signerName = (options.signerName || "Loveneet Suite Local Signer").trim().slice(0, 100);
  const organization = (options.organization || "Loveneet Suite Offline PKI").trim().slice(0, 100);
  const reason = (options.reason || "Document approved and digitally signed offline").trim().slice(0, 200);
  const location = (options.location || "Local Office Server").trim().slice(0, 120);

  const keyMaterial = options.pkcs12Buffer
    ? { ...loadPkcs12(options.pkcs12Buffer, options.pkcs12Password || ""), selfSigned: false }
    : { ...generateSelfSignedCert(signerName, organization), selfSigned: true };

  const pdfDoc = await PDFDocument.load(inputPdfBytes, { ignoreEncryption: false });
  const pages = pdfDoc.getPages();
  if (!pages.length) {
    throw new Error("PDF has no pages to sign.");
  }

  const targetPageIndex = Math.max(0, Math.min(pages.length - 1, (options.pageNumber || 1) - 1));
  const targetPage = pages[targetPageIndex];
  const fp = certFingerprintSha256(keyMaterial.cert);
  const signingTimeStr = new Date().toISOString();

  // Optional visual signature block (supplementary to the cryptographic signature)
  if (options.visualStamp !== false) {
    const fontBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
    const fontReg = await pdfDoc.embedFont(StandardFonts.Helvetica);
    const boxW = 240;
    const boxH = 68;
    const boxX = Math.max(24, targetPage.getWidth() - boxW - 28);
    const boxY = 26;

    targetPage.drawRectangle({
      x: boxX,
      y: boxY,
      width: boxW,
      height: boxH,
      color: rgb(0.96, 0.98, 1),
      borderColor: rgb(0.16, 0.37, 0.68),
      borderWidth: 1.2,
    });
    targetPage.drawText("DIGITALLY SIGNED (PKCS#7 / SHA-256)", {
      x: boxX + 8,
      y: boxY + boxH - 14,
      size: 7.5,
      font: fontBold,
      color: rgb(0.11, 0.28, 0.56),
    });
    targetPage.drawText(`Signer: ${getAttr(keyMaterial.cert.subject.attributes, "commonName", signerName).slice(0, 38)}`, {
      x: boxX + 8,
      y: boxY + boxH - 27,
      size: 8,
      font: fontBold,
      color: rgb(0.1, 0.14, 0.22),
    });
    targetPage.drawText(`Date: ${signingTimeStr.slice(0, 19).replace("T", " ")} UTC`, {
      x: boxX + 8,
      y: boxY + boxH - 39,
      size: 7,
      font: fontReg,
      color: rgb(0.25, 0.3, 0.4),
    });
    targetPage.drawText(`Reason: ${reason.slice(0, 40)}`, {
      x: boxX + 8,
      y: boxY + boxH - 50,
      size: 7,
      font: fontReg,
      color: rgb(0.25, 0.3, 0.4),
    });
    targetPage.drawText(`SHA-256: ${fp.slice(0, 32)}...`, {
      x: boxX + 8,
      y: boxY + boxH - 61,
      size: 6.2,
      font: fontReg,
      color: rgb(0.35, 0.4, 0.5),
    });
  }

  // Embed standard PDF Signature Dictionary (/Type /Sig) + AcroForm /SigFlags
  const byteRangePlaceholder = PDFArray.withContext(pdfDoc.context);
  byteRangePlaceholder.push(PDFNumber.of(0));
  byteRangePlaceholder.push(PDFNumber.of(999999999));
  byteRangePlaceholder.push(PDFNumber.of(999999999));
  byteRangePlaceholder.push(PDFNumber.of(999999999));

  const sigDict = pdfDoc.context.obj({
    Type: PDFName.of("Sig"),
    Filter: PDFName.of("Adobe.PPKLite"),
    SubFilter: PDFName.of("adbe.pkcs7.detached"),
    ByteRange: byteRangePlaceholder,
    Contents: PDFHexString.of("0".repeat(PLACEHOLDER_HEX_LEN)),
    Reason: PDFString.of(reason),
    Location: PDFString.of(location),
    Name: PDFString.of(getAttr(keyMaterial.cert.subject.attributes, "commonName", signerName)),
    M: PDFString.of(`D:${signingTimeStr.replace(/[-:T]/g, "").slice(0, 14)}Z`),
  });
  const sigDictRef = pdfDoc.context.register(sigDict);

  const widgetDict = pdfDoc.context.obj({
    Type: PDFName.of("Annot"),
    Subtype: PDFName.of("Widget"),
    FT: PDFName.of("Sig"),
    Rect: [0, 0, 0, 0],
    V: sigDictRef,
    T: PDFString.of(`LoveneetSig_${Date.now()}`),
    F: 4,
    P: targetPage.ref,
  });
  const widgetRef = pdfDoc.context.register(widgetDict);

  // Attach widget to target page Annots
  const existingAnnots = targetPage.node.lookupMaybe(PDFName.of("Annots"), PDFArray);
  if (existingAnnots) {
    existingAnnots.push(widgetRef);
  } else {
    const annotsArr = pdfDoc.context.obj([widgetRef]);
    targetPage.node.set(PDFName.of("Annots"), annotsArr);
  }

  // Ensure Catalog AcroForm references widget and sets SigFlags=3
  const catalog = pdfDoc.catalog;
  let acroForm = catalog.lookupMaybe(PDFName.of("AcroForm"), PDFDict);
  if (!acroForm) {
    acroForm = pdfDoc.context.obj({
      Fields: [widgetRef],
      SigFlags: 3,
    });
    catalog.set(PDFName.of("AcroForm"), acroForm);
  } else {
    const fields = acroForm.lookupMaybe(PDFName.of("Fields"), PDFArray);
    if (fields) {
      fields.push(widgetRef);
    } else {
      acroForm.set(PDFName.of("Fields"), pdfDoc.context.obj([widgetRef]));
    }
    acroForm.set(PDFName.of("SigFlags"), PDFNumber.of(3));
  }

  // Save without object streams so /ByteRange and /Contents are plain-byte addressable
  const rawBytes = Buffer.from(await pdfDoc.save({ useObjectStreams: false }));
  const rawLatin1 = rawBytes.toString("latin1");

  const contentsMarker = `<${"0".repeat(PLACEHOLDER_HEX_LEN)}>`;
  const contentsIdx = rawLatin1.indexOf(contentsMarker);
  if (contentsIdx === -1) {
    throw new Error("Could not locate PDF signature placeholder for cryptographic signing.");
  }

  const byteRangeRegex = /\/ByteRange\s*\[\s*0\s+999999999\s+999999999\s+999999999\s*\]/;
  const brMatch = byteRangeRegex.exec(rawLatin1);
  if (!brMatch) {
    throw new Error("Could not locate PDF ByteRange placeholder.");
  }

  const part1Start = 0;
  const part1Len = contentsIdx;
  const part2Start = contentsIdx + contentsMarker.length;
  const part2Len = rawBytes.length - part2Start;

  const actualByteRange = `/ByteRange [${part1Start} ${part1Len} ${part2Start} ${part2Len}]`;
  if (actualByteRange.length > brMatch[0].length) {
    throw new Error("Actual ByteRange exceeded placeholder width.");
  }
  const paddedByteRange = actualByteRange + " ".repeat(brMatch[0].length - actualByteRange.length);

  // Patch ByteRange in buffer BEFORE hashing
  const patchedBytes = Buffer.from(rawBytes);
  Buffer.from(paddedByteRange, "latin1").copy(patchedBytes, brMatch.index);

  // Extract exact signed byte ranges (excluding <Contents>)
  const signedData = Buffer.concat([
    patchedBytes.subarray(part1Start, part1Start + part1Len),
    patchedBytes.subarray(part2Start, part2Start + part2Len),
  ]);

  // Create real PKCS#7 detached SignedData signature using node-forge
  const p7 = forge.pkcs7.createSignedData();
  p7.content = forge.util.createBuffer(signedData.toString("binary"), "raw");
  p7.addCertificate(keyMaterial.cert);
  for (const ca of keyMaterial.caCerts) {
    p7.addCertificate(ca);
  }
  p7.addSigner({
    key: keyMaterial.privateKey as any,
    certificate: keyMaterial.cert,
    digestAlgorithm: forge.pki.oids.sha256,
    authenticatedAttributes: [
      { type: forge.pki.oids.contentType, value: forge.pki.oids.data },
      { type: forge.pki.oids.messageDigest },
      { type: forge.pki.oids.signingTime, value: new Date() as any },
    ],
  });
  p7.sign({ detached: true });

  const derBytes = forge.asn1.toDer(p7.toAsn1()).getBytes();
  const hexSig = Buffer.from(derBytes, "binary").toString("hex").toUpperCase();
  if (hexSig.length > PLACEHOLDER_HEX_LEN) {
    throw new Error("Generated PKCS#7 signature exceeded reserved buffer size.");
  }
  const paddedHex = `<${hexSig}${"0".repeat(PLACEHOLDER_HEX_LEN - hexSig.length)}>`;
  Buffer.from(paddedHex, "latin1").copy(patchedBytes, contentsIdx);

  return {
    signedPdf: patchedBytes,
    certificateInfo: {
      commonName: getAttr(keyMaterial.cert.subject.attributes, "commonName", signerName),
      organization: getAttr(keyMaterial.cert.subject.attributes, "organizationName", organization),
      serialNumber: keyMaterial.cert.serialNumber,
      fingerprintSha256: fp,
      validFrom: keyMaterial.cert.validity.notBefore.toISOString(),
      validTo: keyMaterial.cert.validity.notAfter.toISOString(),
      selfSigned: keyMaterial.selfSigned,
    },
  };
}

/**
 * Verifies embedded PKCS#7 detached PDF digital signatures and checks document ByteRange integrity.
 */
export function verifyPdfSignatures(pdfBuffer: Buffer): SignatureVerificationResult {
  const latin1 = pdfBuffer.toString("latin1");
  const sigRegex = /\/ByteRange\s*\[\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s*\]/g;
  const signatures: SignatureVerificationResult["signatures"] = [];

  let match: RegExpExecArray | null;
  let index = 0;

  while ((match = sigRegex.exec(latin1)) !== null) {
    index += 1;
    const b0 = Number(match[1]);
    const b1 = Number(match[2]);
    const b2 = Number(match[3]);
    const b3 = Number(match[4]);
    const byteRange = [b0, b1, b2, b3];

    const entry: SignatureVerificationResult["signatures"][number] = {
      index,
      integrityValid: false,
      cryptographicValid: false,
      byteRange,
      signedBytesLength: b1 + b3,
      totalFileBytes: pdfBuffer.length,
      coversWholeDocument: b0 === 0 && b2 + b3 === pdfBuffer.length,
      signerCommonName: "",
      signerOrganization: "",
      issuerCommonName: "",
      serialNumber: "",
      validFrom: "",
      validTo: "",
      fingerprintSha256: "",
      signingTime: null,
      reason: "",
      location: "",
    };

    try {
      if (b0 < 0 || b1 < 0 || b2 < b0 + b1 || b2 + b3 > pdfBuffer.length) {
        throw new Error("Invalid ByteRange boundaries.");
      }

      // Extract hex /Contents located directly between b0+b1 and b2
      const gap = latin1.slice(b0 + b1, b2).trim();
      const hexMatch = gap.match(/^<([0-9A-Fa-f\s]+)>$/);
      if (!hexMatch) {
        throw new Error("Signature /Contents hex block not found at ByteRange gap.");
      }

      // Extract Reason/Location near the signature dictionary
      const dictWindow = latin1.slice(Math.max(0, match.index - 400), Math.min(latin1.length, match.index + 800));
      const reasonM = dictWindow.match(/\/Reason\s*\(([^)]*)\)/);
      const locM = dictWindow.match(/\/Location\s*\(([^)]*)\)/);
      if (reasonM) entry.reason = reasonM[1];
      if (locM) entry.location = locM[1];

      const cleanHex = hexMatch[1].replace(/\s+/g, "").replace(/(00)+$/, "");
      const derBuf = Buffer.from(cleanHex.length % 2 === 0 ? cleanHex : `${cleanHex}0`, "hex");
      const asn1 = forge.asn1.fromDer(forge.util.createBuffer(derBuf.toString("binary"), "raw"));
      const msg = forge.pkcs7.messageFromAsn1(asn1) as any;

      const certs: forge.pki.Certificate[] = msg.certificates || [];
      if (!certs.length) {
        throw new Error("No X.509 certificate embedded inside PKCS#7 signature.");
      }
      const signerCert = certs[0];
      entry.signerCommonName = getAttr(signerCert.subject.attributes, "commonName", "Unknown Signer");
      entry.signerOrganization = getAttr(signerCert.subject.attributes, "organizationName", "");
      entry.issuerCommonName = getAttr(signerCert.issuer.attributes, "commonName", "Unknown Issuer");
      entry.serialNumber = signerCert.serialNumber;
      entry.validFrom = signerCert.validity.notBefore.toISOString();
      entry.validTo = signerCert.validity.notAfter.toISOString();
      entry.fingerprintSha256 = certFingerprintSha256(signerCert);

      // Recompute SHA-256 digest of the exact signed ByteRange bytes
      const signedBytes = Buffer.concat([
        pdfBuffer.subarray(b0, b0 + b1),
        pdfBuffer.subarray(b2, b2 + b3),
      ]);
      const actualDigest = crypto.createHash("sha256").update(signedBytes).digest();

      // Verify digest embedded in SignerInfo authenticatedAttributes (messageDigest OID 1.2.840.113549.1.9.4)
      const rawCapture: any = {};
      const signerInfos = msg.rawCapture?.authenticatedAttributes || [];
      let embeddedDigestBuf: Buffer | null = null;
      let signingTime: string | null = null;

      // Parse SignerInfo from ASN.1 directly to verify both messageDigest & RSA signature
      const signedDataSeq = (asn1.value as any[])[1].value[0].value;
      const signerInfosSet = signedDataSeq[signedDataSeq.length - 1];
      const signerInfoSeq = signerInfosSet.value[0].value;

      let authAttrsAsn1: any = null;
      let signatureOctetStr: string | null = null;

      for (const el of signerInfoSeq) {
        if (el.tagClass === forge.asn1.Class.CONTEXT_SPECIFIC && el.type === 0) {
          authAttrsAsn1 = el;
          for (const attr of el.value) {
            const oid = forge.asn1.derToOid(attr.value[0].value);
            if (oid === forge.pki.oids.messageDigest) {
              const digestOctet = attr.value[1].value[0].value;
              embeddedDigestBuf = Buffer.from(digestOctet, "binary");
            } else if (oid === forge.pki.oids.signingTime) {
              signingTime = String(attr.value[1].value[0].value || "");
            }
          }
        }
        if (el.tagClass === forge.asn1.Class.UNIVERSAL && el.type === forge.asn1.Type.OCTETSTRING) {
          signatureOctetStr = el.value;
        }
      }

      void rawCapture;
      void signerInfos;
      entry.signingTime = signingTime;

      if (!embeddedDigestBuf) {
        throw new Error("Signed messageDigest attribute missing in PKCS#7 SignerInfo.");
      }
      entry.integrityValid =
        embeddedDigestBuf.length === actualDigest.length &&
        crypto.timingSafeEqual(embeddedDigestBuf, actualDigest);

      // Verify RSA signature over DER-encoded SET OF authenticatedAttributes
      if (authAttrsAsn1 && signatureOctetStr) {
        const setAsn1 = forge.asn1.create(
          forge.asn1.Class.UNIVERSAL,
          forge.asn1.Type.SET,
          true,
          authAttrsAsn1.value
        );
        const authAttrDer = forge.asn1.toDer(setAsn1).getBytes();
        const md = forge.md.sha256.create();
        md.update(authAttrDer, "raw");
        const pubKey = signerCert.publicKey as forge.pki.rsa.PublicKey;
        entry.cryptographicValid = pubKey.verify(md.digest().bytes(), signatureOctetStr);
      }
    } catch (err: any) {
      entry.error = err?.message || "Signature verification failed.";
    }

    signatures.push(entry);
  }

  return {
    signed: signatures.length > 0,
    valid: signatures.length > 0 && signatures.every((s) => s.integrityValid && s.cryptographicValid),
    integrityVerified: signatures.length > 0 && signatures.every((s) => s.integrityValid),
    signatureCount: signatures.length,
    signatures,
  };
}
