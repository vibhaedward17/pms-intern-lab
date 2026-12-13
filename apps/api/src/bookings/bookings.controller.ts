import { Body, Controller, Get, Inject, Param, Post, Query } from "@nestjs/common"
import {
  addDays,
  todayIn,
  nightsBetween,
} from "@pms/domain"

import {
  availabilityQuery,
  createBookingInput,
  listBookingsQuery,
  MAX_STAY_NIGHTS,
  MAX_BOOKING_HORIZON_DAYS,
} from "@pms/contracts"
import { DomainError } from "../common/domain-error"
import { AvailabilityService } from "./availability.service"
import { BookingService } from "./booking.service"

@Controller("api")
export class BookingsController {
  constructor(
    @Inject(BookingService) private readonly bookings: BookingService,
    @Inject(AvailabilityService) private readonly availability: AvailabilityService,
  ) {}

  /**
   * Seeded defect D2 (TASKS.md, hidden test #9):
   * the body is parsed for *shape* only. checkOut <= checkIn, past dates,
   * zero-night stays and the booking horizon are all accepted here and only
   * fail later inside Postgres — as a 500.
   */
 @Post("bookings")
async create(@Body() body: unknown) {
  const today = todayIn(process.env.PROPERTY_TZ ?? "Asia/Kolkata")

  const input = createBookingInput.superRefine((data, ctx) => {
    if (data.checkOut <= data.checkIn) {
      ctx.addIssue({
        code: "custom",
        path: ["checkOut"],
        message: "Check-out must be after check-in",
      })
    }

    if (data.checkIn < today) {
      ctx.addIssue({
        code: "custom",
        path: ["checkIn"],
        message: "Check-in cannot be in the past",
      })
    }

    if (nightsBetween(data.checkIn, data.checkOut) > MAX_STAY_NIGHTS) {
      ctx.addIssue({
        code: "custom",
        path: ["checkOut"],
        message: `Stay cannot exceed ${MAX_STAY_NIGHTS} nights`,
      })
    }

    if (data.checkIn > addDays(today, MAX_BOOKING_HORIZON_DAYS)) {
      ctx.addIssue({
        code: "custom",
        path: ["checkIn"],
        message: "Check-in is beyond the booking horizon",
      })
    }
  }).parse(body)

  return this.bookings.createBooking(input)
}

  /** Seeded gap (#11–#13): front-desk actions are not implemented. */
  @Post("bookings/:id/:action")
  async action(@Param("id") _id: string, @Param("action") action: string) {
    throw new DomainError("not_implemented", `Booking action '${action}' is not implemented yet`, 501)
  }

  /** Seeded gap (#15): maintenance blocks cannot be created through the API. */
  @Post("room-blocks")
  async createBlock(@Body() _body: unknown) {
    throw new DomainError("not_implemented", "Room blocks are not implemented yet", 501)
  }

  @Get("bookings")
  async list(@Query() query: unknown) {
    return this.bookings.list(listBookingsQuery.parse(query))
  }

  @Get("availability")
  async availabilityFor(@Query() query: unknown) {
    const q = availabilityQuery.parse(query)
    return this.availability.forRange(q.roomTypeId, q.from, q.to)
  }
}
