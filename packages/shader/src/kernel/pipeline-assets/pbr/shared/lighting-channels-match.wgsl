fn lightingChannelsMatch(light_mask: u32, receiver_mask: u32) -> bool {
  return (light_mask & receiver_mask) != 0u;
}
