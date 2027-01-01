// The rules for a lead's details, shared by the lead form and the import from a file.
import { z } from 'zod';
import { emailField, phoneField, required, text } from '../lib/http.ts';

export const leadDetails = {
  businessName: required(160, 'Business name'), contactName: required(120, 'Contact person'),
  email: z.union([z.literal(''), emailField]),
  phone: phoneField,
  place: text(120), interestedIn: text(160),
};
