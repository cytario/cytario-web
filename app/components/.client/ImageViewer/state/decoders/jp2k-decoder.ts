import { GenericDecoder, type DecoderParameters } from "./genericDecoder";

export class JP2KDecoder extends GenericDecoder {
  constructor(parameters: DecoderParameters) {
    super(parameters);
  }

  public getDecoderId(): string {
    return "jp2k-decoder";
  }
}
