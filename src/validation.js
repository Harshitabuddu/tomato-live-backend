import { AppError } from './errors.js';

export function assertObject(value, fieldName = 'body') {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new AppError(400, 'VALIDATION_ERROR', `${fieldName} must be a JSON object`);
  }
  return value;
}

export function assertString(value, fieldName, { min = 1, max = 500, optional = false } = {}) {
  if (value === undefined || value === null || value === '') {
    if (optional) return undefined;
    throw new AppError(400, 'VALIDATION_ERROR', `${fieldName} is required`);
  }
  if (typeof value !== 'string') {
    throw new AppError(400, 'VALIDATION_ERROR', `${fieldName} must be a string`);
  }
  const trimmed = value.trim();
  if (trimmed.length < min || trimmed.length > max) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      `${fieldName} length must be between ${min} and ${max}`
    );
  }
  return trimmed;
}

export function assertNumber(value, fieldName, { min = -Infinity, max = Infinity, integer = false, optional = false } = {}) {
  if (value === undefined || value === null) {
    if (optional) return undefined;
    throw new AppError(400, 'VALIDATION_ERROR', `${fieldName} is required`);
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new AppError(400, 'VALIDATION_ERROR', `${fieldName} must be a finite number`);
  }
  if (integer && !Number.isInteger(value)) {
    throw new AppError(400, 'VALIDATION_ERROR', `${fieldName} must be an integer`);
  }
  if (value < min || value > max) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      `${fieldName} must be between ${min} and ${max}`
    );
  }
  return value;
}

export function assertLatLng(obj, fieldName = 'location', { optional = false } = {}) {
  if (obj === undefined || obj === null) {
    if (optional) return undefined;
    throw new AppError(400, 'VALIDATION_ERROR', `${fieldName} is required`);
  }
  assertObject(obj, fieldName);
  const lat = assertNumber(obj.lat, `${fieldName}.lat`, { min: -90, max: 90 });
  const lng = assertNumber(obj.lng, `${fieldName}.lng`, { min: -180, max: 180 });
  return { lat, lng };
}

export function assertEnum(value, allowedValues, fieldName, { optional = false } = {}) {
  if (value === undefined || value === null) {
    if (optional) return undefined;
    throw new AppError(400, 'VALIDATION_ERROR', `${fieldName} is required`);
  }
  if (typeof value !== 'string' || !allowedValues.includes(value)) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      `${fieldName} must be one of: ${allowedValues.join(', ')}`
    );
  }
  return value;
}

export function roundMoney(value) {
  return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
}
