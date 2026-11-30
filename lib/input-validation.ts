import { z } from "zod";

export const experienceYearsSchema = z.number({ error: "Số năm kinh nghiệm phải là số nguyên từ 0 đến 80." })
  .int("Số năm kinh nghiệm phải là số nguyên.").min(0, "Số năm kinh nghiệm không được âm.")
  .max(80, "Số năm kinh nghiệm không được vượt quá 80.");

export const formExperienceYearsSchema = z.preprocess((value) => {
  if (value === null || value === undefined || (typeof value === "string" && !value.trim())) return null;
  return typeof value === "string" ? Number(value) : value;
}, experienceYearsSchema.nullable());

export const workMonthSchema = z.string().trim().regex(/^\d{4}-(?:0[1-9]|1[0-2])$/, "Vui lòng chọn tháng hợp lệ.");
export const workDateSchema = z.string().trim().pipe(z.iso.date({ error: "Vui lòng chọn ngày hợp lệ." }));
