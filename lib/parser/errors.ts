export function extractionErrorResponse(error: unknown) {
  const code = error instanceof Error ? error.message : "";
  if (code === "OCR_BUSY" || code === "OCR_QUEUE_TIMEOUT") return {
    status: 429, error: "Hệ thống đọc CV đang bận. Vui lòng thử lại sau ít phút.",
  };
  if (code === "OCR_TIMEOUT") return {
    status: 504, error: "Đọc CV vượt quá thời gian cho phép. Vui lòng dùng file rõ hơn hoặc ít trang hơn.",
  };
  if (code === "PDF_PAGE_LIMIT") return {
    status: 422, error: "CV chỉ hỗ trợ tối đa 20 trang. Vui lòng tách hoặc rút gọn file.",
  };
  if (code === "PDF_IMAGE_LIMIT" || code === "PDF_RESOURCE_LIMIT") return {
    status: 422, error: "PDF chứa ảnh hoặc dữ liệu quá lớn để xử lý an toàn. Vui lòng giảm độ phân giải hoặc chia nhỏ file.",
  };
  if (code === "GEMINI_INCOMPLETE_RESPONSE") return {
    status: 422, error: "AI chưa đọc xong CV hoặc phản hồi bị ngắt. Vui lòng thử lại, đổi model hoặc chia nhỏ file.",
  };
  return null;
}
