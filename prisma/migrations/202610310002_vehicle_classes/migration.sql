-- Create VehicleClass enum and add vehicleClass and modelName to Vehicle
CREATE TYPE "VehicleClass" AS ENUM ('FOURTEEN_SEATER', 'MINIBUS', 'BUS', 'SHUTTLE');

ALTER TABLE "Vehicle" ADD COLUMN "vehicleClass" "VehicleClass" NOT NULL DEFAULT 'FOURTEEN_SEATER';
ALTER TABLE "Vehicle" ADD COLUMN "modelName" TEXT;
