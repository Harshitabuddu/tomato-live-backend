export function buildOpenApiSpec(baseUrl = '') {
  const servers = baseUrl ? [{ url: baseUrl, description: 'Current server' }] : [{ url: '/', description: 'Current server' }];

  return {
    openapi: '3.1.0',
    info: {
      title: 'Tomato Live — Order Dispatch & Live Tracking API',
      version: '1.0.0',
      description:
        'Production-style backend for high-throughput order dispatch, rider location ingestion (Geohash spatial grid + 60s offline detection), atomic concurrency-safe offer acceptance, SSE real-time tracking with live ETA, signed HMAC-SHA256 payment webhooks, and grounded AI support with ops delay classification.'
    },
    servers,
    tags: [
      { name: 'System', description: 'Health, metrics, and ops diagnostics' },
      { name: 'Auth', description: 'JWT registration, login, and identity' },
      { name: 'Orders', description: 'Idempotent order creation, state machine, and timeline' },
      { name: 'Tracking', description: 'Real-time SSE order tracking and live ETA' },
      { name: 'Riders', description: 'Location pings, nearby queries, offers, and atomic acceptance' },
      { name: 'Payments', description: 'HMAC-SHA256 signed payment webhook processing' },
      { name: 'Support', description: 'Grounded AI support with tool calls and delay classification' },
      { name: 'Eval', description: 'Automated evaluation test hooks (gated by ENABLE_EVAL_HOOKS)' }
    ],
    components: {
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'JWT',
          description: 'HS256 JWT token issued by /api/auth/login or /api/eval/actors'
        }
      },
      schemas: {
        ErrorResponse: {
          type: 'object',
          required: ['error'],
          properties: {
            error: {
              type: 'object',
              required: ['code', 'message', 'request_id'],
              properties: {
                code: { type: 'string', example: 'INVALID_STATE_TRANSITION' },
                message: { type: 'string', example: "Illegal transition from 'PLACED' to 'DELIVERED'" },
                details: { type: 'object' },
                request_id: { type: 'string' }
              }
            }
          }
        },
        LatLng: {
          type: 'object',
          required: ['lat', 'lng'],
          properties: {
            lat: { type: 'number', minimum: -90, maximum: 90, example: 12.9716 },
            lng: { type: 'number', minimum: -180, maximum: 180, example: 77.5946 }
          }
        },
        Order: {
          type: 'object',
          required: ['id', 'status', 'total'],
          properties: {
            id: { type: 'string', example: 'ord_9b1f2c3d4e5f6a7b' },
            status: {
              type: 'string',
              enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']
            },
            total: { type: 'number', example: 350 },
            currency: { type: 'string', example: 'INR' },
            payment_status: { type: 'string', enum: ['PENDING', 'SUCCEEDED', 'FAILED'] },
            customer_id: { type: 'string' },
            restaurant_id: { type: 'string' },
            rider_id: { type: ['string', 'null'] },
            items: { type: 'array', items: { type: 'object' } },
            pickup: { $ref: '#/components/schemas/LatLng' },
            dropoff: { $ref: '#/components/schemas/LatLng' },
            surge_multiplier: { type: 'number', example: 1.0 },
            batched_with_order_id: { type: ['string', 'null'] },
            eta_seconds: { type: ['integer', 'null'] },
            eta_minutes: { type: ['integer', 'null'] },
            rider_location: { type: ['object', 'null'] },
            timestamps: { type: 'object' }
          }
        }
      }
    },
    paths: {
      '/health': {
        get: {
          tags: ['System'],
          summary: 'Health check',
          responses: { '200': { description: 'Service healthy' } }
        }
      },
      '/api/ops/metrics': {
        get: {
          tags: ['System'],
          summary: 'Dispatch metrics, queue depth, spatial store stats, and invariant audit',
          responses: { '200': { description: 'Metrics snapshot' } }
        }
      },
      '/api/ops/delays': {
        get: {
          tags: ['Support'],
          summary: 'Ops delay classification summary across active orders',
          security: [{ bearerAuth: [] }],
          responses: { '200': { description: 'Delay breakdown by reason code' } }
        }
      },
      '/api/auth/register': {
        post: {
          tags: ['Auth'],
          summary: 'Register a new user (customer, restaurant, rider, admin)',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['email', 'password', 'role'],
                  properties: {
                    name: { type: 'string' },
                    email: { type: 'string' },
                    password: { type: 'string', minLength: 6 },
                    role: { type: 'string', enum: ['customer', 'restaurant', 'rider', 'admin'] },
                    capacity: { type: 'integer', minimum: 1, maximum: 10 },
                    location: { $ref: '#/components/schemas/LatLng' }
                  }
                }
              }
            }
          },
          responses: { '201': { description: 'User created with JWT token' } }
        }
      },
      '/api/auth/login': {
        post: {
          tags: ['Auth'],
          summary: 'Login and obtain JWT token',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['email', 'password'],
                  properties: {
                    email: { type: 'string' },
                    password: { type: 'string' }
                  }
                }
              }
            }
          },
          responses: { '200': { description: 'Authenticated with JWT token' } }
        }
      },
      '/api/auth/me': {
        get: {
          tags: ['Auth'],
          summary: 'Get authenticated actor identity',
          security: [{ bearerAuth: [] }],
          responses: { '200': { description: 'Current actor' } }
        }
      },
      '/api/eval/actors': {
        post: {
          tags: ['Eval'],
          summary: 'Create seeded riders, restaurants, and customers near a coordinate (env flag gated)',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['riders', 'restaurants', 'customers', 'near'],
                  properties: {
                    riders: { type: 'integer', minimum: 0, maximum: 1000, example: 5 },
                    restaurants: { type: 'integer', minimum: 0, maximum: 500, example: 2 },
                    customers: { type: 'integer', minimum: 0, maximum: 1000, example: 2 },
                    near: { $ref: '#/components/schemas/LatLng' },
                    rider_capacity: { type: 'integer', minimum: 1, maximum: 10, default: 2 }
                  }
                }
              }
            }
          },
          responses: {
            '201': { description: 'Seeded actors with JWT tokens' },
            '403': { description: 'ENABLE_EVAL_HOOKS is disabled' }
          }
        }
      },
      '/api/orders': {
        get: {
          tags: ['Orders'],
          summary: 'List orders visible to the authenticated actor',
          security: [{ bearerAuth: [] }],
          responses: { '200': { description: 'Order list' } }
        },
        post: {
          tags: ['Orders'],
          summary: 'Create an order idempotently (requires Idempotency-Key header)',
          security: [{ bearerAuth: [] }],
          parameters: [
            {
              name: 'Idempotency-Key',
              in: 'header',
              required: true,
              schema: { type: 'string' },
              description: 'Unique client-generated key to prevent duplicate orders'
            }
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['restaurant_id'],
                  properties: {
                    restaurant_id: { type: 'string' },
                    items: {
                      type: 'array',
                      items: {
                        type: 'object',
                        properties: {
                          name: { type: 'string' },
                          quantity: { type: 'integer' },
                          price: { type: 'number' }
                        }
                      }
                    },
                    total: { type: 'number' },
                    dropoff: { $ref: '#/components/schemas/LatLng' },
                    currency: { type: 'string', default: 'INR' }
                  }
                }
              }
            }
          },
          responses: {
            '201': { description: 'Order created', content: { 'application/json': { schema: { $ref: '#/components/schemas/Order' } } } },
            '200': { description: 'Idempotent replay returning existing order' },
            '409': { description: 'Idempotency key reused with different payload' }
          }
        }
      },
      '/api/orders/{id}': {
        get: {
          tags: ['Orders'],
          summary: 'Get order details (includes id, status, total, ETA, rider_location)',
          security: [{ bearerAuth: [] }],
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: {
            '200': { description: 'Order details', content: { 'application/json': { schema: { $ref: '#/components/schemas/Order' } } } },
            '404': { description: 'Order not found' }
          }
        }
      },
      '/api/orders/{id}/status': {
        post: {
          tags: ['Orders'],
          summary: 'Transition order state (PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED / CANCELLED)',
          security: [{ bearerAuth: [] }],
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['status'],
                  properties: {
                    status: {
                      type: 'string',
                      enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']
                    },
                    reason: { type: 'string' }
                  }
                }
              }
            }
          },
          responses: {
            '200': { description: 'Updated order' },
            '409': { description: 'Illegal transition, payment required, or missing rider' }
          }
        }
      },
      '/api/orders/{id}/events': {
        get: {
          tags: ['Orders'],
          summary: 'Get immutable audit event timeline for an order',
          security: [{ bearerAuth: [] }],
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { '200': { description: 'Event timeline' } }
        }
      },
      '/api/orders/{id}/track': {
        get: {
          tags: ['Tracking'],
          summary: 'Subscribe to live order updates via Server-Sent Events (SSE)',
          security: [{ bearerAuth: [] }],
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'token', in: 'query', required: false, schema: { type: 'string' }, description: 'Optional JWT for browser EventSource' }
          ],
          responses: {
            '200': {
              description: 'text/event-stream emitting order.snapshot, order.status, rider.location, eta.updated, offer.created, offer.accepted, offer.expired'
            }
          }
        }
      },
      '/api/riders/nearby': {
        get: {
          tags: ['Riders'],
          summary: 'Query online riders within radius using Geohash spatial grid',
          security: [{ bearerAuth: [] }],
          parameters: [
            { name: 'lat', in: 'query', required: true, schema: { type: 'number' } },
            { name: 'lng', in: 'query', required: true, schema: { type: 'number' } },
            { name: 'radius_km', in: 'query', required: false, schema: { type: 'number', default: 5 } }
          ],
          responses: { '200': { description: 'Nearby online riders sorted by distance' } }
        }
      },
      '/api/riders/{id}': {
        get: {
          tags: ['Riders'],
          summary: 'Get rider profile, capacity, active order count, and live location',
          security: [{ bearerAuth: [] }],
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { '200': { description: 'Rider details' } }
        }
      },
      '/api/riders/{id}/location': {
        post: {
          tags: ['Riders'],
          summary: 'Ingest rider GPS ping (buffered write-behind + realtime SSE fan-out + ETA recompute)',
          security: [{ bearerAuth: [] }],
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['lat', 'lng'],
                  properties: {
                    lat: { type: 'number' },
                    lng: { type: 'number' },
                    heading: { type: 'number' },
                    speed_mps: { type: 'number' },
                    timestamp: { type: 'integer', description: 'Optional unix ms timestamp for out-of-order protection' }
                  }
                }
              }
            }
          },
          responses: { '200': { description: 'Location ingested' } }
        }
      },
      '/api/riders/{id}/offers': {
        get: {
          tags: ['Riders'],
          summary: 'List active dispatch offers for a rider',
          security: [{ bearerAuth: [] }],
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'status', in: 'query', required: false, schema: { type: 'string', enum: ['PENDING', 'ALL'] } }
          ],
          responses: {
            '200': {
              description: 'Active offers',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      offers: {
                        type: 'array',
                        items: {
                          type: 'object',
                          required: ['offer_id', 'order_id'],
                          properties: {
                            offer_id: { type: 'string' },
                            order_id: { type: 'string' },
                            status: { type: 'string' },
                            distance_km: { type: 'number' },
                            batched: { type: 'boolean' },
                            expires_at: { type: 'string' }
                          }
                        }
                      }
                    }
                  }
                }
              }
            }
          }
        }
      },
      '/api/riders/{id}/offers/{offerId}/accept': {
        post: {
          tags: ['Riders'],
          summary: 'Atomically accept a dispatch offer (guards against expiry, double assignment, and over-capacity)',
          security: [{ bearerAuth: [] }],
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'offerId', in: 'path', required: true, schema: { type: 'string' } }
          ],
          responses: {
            '200': { description: 'Offer accepted and order assigned' },
            '409': { description: 'Offer expired, already assigned, or rider at capacity' }
          }
        }
      },
      '/api/riders/{id}/offers/{offerId}/decline': {
        post: {
          tags: ['Riders'],
          summary: 'Decline a pending offer and immediately redispatch to the next nearest rider',
          security: [{ bearerAuth: [] }],
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'offerId', in: 'path', required: true, schema: { type: 'string' } }
          ],
          responses: { '200': { description: 'Offer declined and redispatch enqueued' } }
        }
      },
      '/api/payments/webhook': {
        post: {
          tags: ['Payments'],
          summary: 'HMAC-SHA256 signed payment webhook (idempotent, replay-protected)',
          parameters: [
            {
              name: 'X-Signature',
              in: 'header',
              required: true,
              schema: { type: 'string' },
              description: 't=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>'
            }
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['id', 'type', 'data'],
                  properties: {
                    id: { type: 'string', example: 'evt_123456' },
                    type: { type: 'string', enum: ['payment.succeeded', 'payment.failed'] },
                    data: {
                      type: 'object',
                      required: ['order_id', 'amount'],
                      properties: {
                        order_id: { type: 'string' },
                        amount: { type: 'number' }
                      }
                    }
                  }
                }
              }
            }
          },
          responses: {
            '200': { description: 'Webhook accepted (or safely deduplicated)' },
            '401': { description: 'Forged signature or expired timestamp' }
          }
        }
      },
      '/api/support/ask': {
        post: {
          tags: ['Support'],
          summary: 'Grounded AI support answering order status and delay causes via tool calls',
          security: [{ bearerAuth: [] }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['order_id', 'question'],
                  properties: {
                    order_id: { type: 'string' },
                    question: { type: 'string', example: 'Where is my order and why is it late?' }
                  }
                }
              }
            }
          },
          responses: {
            '200': { description: 'Grounded answer with tool call evidence and ops delay classification' }
          }
        }
      }
    }
  };
}
