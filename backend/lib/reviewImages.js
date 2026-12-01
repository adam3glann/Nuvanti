import multer from "multer";
import { uploadReviewImage } from "./cloudinary.js";

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1, fields: 1, parts: 2 },
  fileFilter: (req, file, callback) =>
    callback(null, /^image\/(jpeg|png|webp)$/.test(file.mimetype)),
});

function validImage(buffer) {
  return (
    (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) ||
    (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) ) ||
    (buffer.length >= 12 && buffer.toString("ascii", 0, 4) === "RIFF" && buffer.toString("ascii", 8, 12) === "WEBP")
  );
}

export function uploadReviewPhoto(req, res, next) {
  upload.single("image")(req, res, async (error) => {
    if (error) return res.status(error.code === "LIMIT_FILE_SIZE" ? 413 : 400).json({ error: "Upload a JPEG, PNG, or WebP photo under 5 MB." });
    if (!req.file || !validImage(req.file.buffer)) return res.status(400).json({ error: "Upload a valid JPEG, PNG, or WebP photo under 5 MB." });
    try {
      const result = await uploadReviewImage(req.file.buffer);
      req.reviewPhoto = { url: result.url };
      return next();
    } catch (uploadError) {
      return next(uploadError);
    }
  });
}
